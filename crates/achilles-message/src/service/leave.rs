//! Leaving a channel conversation (`POST /v1/conversations/{id}/leave`), including the owner's
//! handover to a named successor.

use achilles_audit::{Actor, AuditContext, AuditEvent, Outcome};
use achilles_perm::{PgTupleWriter, Subject, SubjectType, Tuple, TupleSubject};
use serde::Serialize;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::system_messages::{SystemMessage, insert_system_message};
use super::{MessageService, conversation_object_ref, member_relation};
use crate::archive::archive_when_roster_empty;
use crate::caller::Caller;
use crate::error::MessageError;
use crate::lifecycle::ConversationCloseReason;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::ownership::{HandoverReason, OwnerHandover, record_owner_handover};
use crate::role_queries::{
    fetch_roster, fetch_roster_entry, lock_member_status, lock_roster, set_role,
};
use crate::roles::GroupRole;
use crate::types::{ConversationKind, SystemMessageType};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConversationLeftPayload {
    pub(super) conversation_id: String,
    pub(super) reason: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MembersRemovedPayload {
    pub(super) conversation_id: String,
    pub(super) user_ids: Vec<String>,
}

impl MessageService {
    /// Removes the caller from a `channel` conversation in one transaction, keeping the
    /// conversation and its messages intact. An owner who has other eligible members must use
    /// [`Self::leave_conversation_with_handover`].
    pub async fn leave_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.leave_conversation_with_handover(caller, conversation_id, None)
            .await
    }

    /// Removes the caller from a `channel` conversation. An owner names the successor in
    /// `transfer_to`; without a name, the owner leaves only when no other member is eligible to
    /// take over, and the channel is left without an owner.
    pub async fn leave_conversation_with_handover(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        transfer_to: Option<Uuid>,
    ) -> Result<(), MessageError> {
        self.require_member(caller, conversation_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // Lock the conversation counter row before the roster row so targeted outbox rows on
        // send/buzz never target a member whose leave already committed (docs/chat.md).
        let counter_exists = sqlx::query_scalar::<_, i64>(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if counter_exists.is_none() {
            return Err(MessageError::NotFound);
        }

        // A named successor's membership row comes before the roster, as in a deactivation.
        if let Some(target) = transfer_to {
            lock_member_status(&mut tx, conversation_id, target).await?;
        }
        // Then the whole roster: a leave never interleaves with a transfer, a removal, another leave
        // or a deactivation hand-over on the same channel.
        lock_roster(&mut tx, conversation_id).await?;
        let meta = sqlx::query_as::<_, (String, Option<Uuid>, String, bool)>(
            "SELECT c.kind, c.org_id, cm.role, c.is_external \
             FROM conversation_members cm \
             JOIN conversations c ON c.id = cm.conversation_id \
             WHERE cm.conversation_id = $1 AND cm.org_id = $2 AND cm.user_id = $3 \
             FOR UPDATE OF cm",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let kind = ConversationKind::parse(&meta.0)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {}", meta.0)))?;
        if kind != ConversationKind::Channel {
            return Err(MessageError::Conflict("Only channels can be left."));
        }
        let conv_org_id = meta.1;
        let caller_role = GroupRole::parse(&meta.2)
            .ok_or_else(|| MessageError::Internal(format!("unknown group role: {}", meta.2)))?;
        if caller_role != GroupRole::Owner && transfer_to.is_some() {
            return Err(MessageError::PermissionDenied);
        }
        let successor = if caller_role == GroupRole::Owner {
            leave_successor(&mut tx, caller, conversation_id, transfer_to).await?
        } else {
            None
        };
        let is_external = meta.3;

        sqlx::query(
            "DELETE FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        // Delete both user: and guest: direct tuples in case the caller's org role changed after join.
        let conv_ref = conversation_object_ref(conversation_id)?;
        let member_rel = member_relation()?;
        let tuples = [
            Tuple {
                object: conv_ref.clone(),
                relation: member_rel.clone(),
                subject: TupleSubject::Subject(Subject::new(SubjectType::User, caller.user_id)?),
            },
            Tuple {
                object: conv_ref,
                relation: member_rel,
                subject: TupleSubject::Subject(Subject::new(SubjectType::Guest, caller.user_id)?),
            },
        ];
        PgTupleWriter::delete(&mut tx, caller.org()?, &caller.audit_context()?, &tuples).await?;

        if is_external {
            insert_system_message(
                &mut tx,
                SystemMessage {
                    conversation_id,
                    conv_org_id,
                    kind: SystemMessageType::MemberLeft,
                    actor_org_id: caller.org_id,
                    actor_id: caller.user_id,
                    user_ids: &[caller.user_id],
                },
            )
            .await?;
        }

        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "conversation.member_left".to_owned(),
                object_type: Some("conversation".to_owned()),
                object_id: Some(conversation_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "conversationId": conversation_id.hyphenated().to_string(),
                    "userId": caller.user_id.hyphenated().to_string(),
                }),
            },
        )
        .await?;

        record_departure_events(
            &mut tx,
            conversation_id,
            conv_org_id,
            (caller.org_id, caller.user_id),
            "left",
        )
        .await?;

        if let Some(to_user_id) = successor {
            set_role(&mut tx, conversation_id, to_user_id, GroupRole::Owner).await?;
            record_owner_handover(
                &mut tx,
                OwnerHandover {
                    conversation_id,
                    conversation_org_id: conv_org_id,
                    from_user_id: caller.user_id,
                    to_user_id,
                    reason: HandoverReason::Left,
                    audit_org_id: caller.org_id,
                    actor: caller.actor()?,
                    request_id: caller.request_id.clone(),
                },
            )
            .await?;
        }

        // The last member out archives the group as the system (docs/chat.md, "W2-10 additions").
        let archived_now = archive_when_roster_empty(
            &mut tx,
            conversation_id,
            conv_org_id,
            caller.user_id,
            caller.request_id.clone(),
        )
        .await?;

        if archived_now {
            let system_audit = AuditContext {
                actor: Actor::system(),
                request_id: caller.request_id.clone(),
            };
            self.lifecycle
                .conversation_closed(
                    &mut tx,
                    &system_audit,
                    conversation_id,
                    ConversationCloseReason::Archived,
                    Some((caller.org_id, caller.user_id)),
                )
                .await
                .map_err(|err| MessageError::Internal(err.to_string()))?;
        } else {
            let audit = caller.audit_context()?;
            self.lifecycle
                .member_left(
                    &mut tx,
                    &audit,
                    conversation_id,
                    caller.org_id,
                    caller.user_id,
                )
                .await
                .map_err(|err| MessageError::Internal(err.to_string()))?;
        }

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }
}

/// The successor an owner's leave needs. A named successor must be an eligible roster member other
/// than the owner. Without a name, the owner may leave only when nobody else is eligible.
async fn leave_successor(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    transfer_to: Option<Uuid>,
) -> Result<Option<Uuid>, MessageError> {
    if let Some(target) = transfer_to {
        let entry = fetch_roster_entry(conn, conversation_id, target)
            .await?
            .ok_or(MessageError::NotFound)?;
        if target == caller.user_id || !entry.is_eligible() {
            return Err(MessageError::Conflict(
                "Ownership can only move to an active internal member who is not a guest.",
            ));
        }
        return Ok(Some(target));
    }

    let roster = fetch_roster(conn, conversation_id, None).await?;
    if roster
        .iter()
        .any(|entry| entry.user_id != caller.user_id && entry.is_eligible())
    {
        return Err(MessageError::OwnerTransferRequired);
    }
    Ok(None)
}

/// Writes `conversation.left` for the departed user and `conversation.members_removed` for the
/// conversation. `departed` is `(org_id, user_id)` of the roster row that ends.
pub(super) async fn record_departure_events(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    conversation_org_id: Option<Uuid>,
    departed: (Uuid, Uuid),
    reason: &'static str,
) -> Result<(), MessageError> {
    let conv_id_str = conversation_id.hyphenated().to_string();

    let left_payload = serde_json::to_value(ConversationLeftPayload {
        conversation_id: conv_id_str.clone(),
        reason,
    })
    .map_err(|err| MessageError::Internal(format!("serialize conversation.left: {err}")))?;
    insert_outbox_event(
        conn,
        NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: conversation_org_id,
            event_type: "conversation.left",
            conversation_id,
            target: Some(departed),
            payload: left_payload,
            timestamp_from_send_lock: false,
        },
    )
    .await?;

    let removed_payload = serde_json::to_value(MembersRemovedPayload {
        conversation_id: conv_id_str,
        user_ids: vec![departed.1.hyphenated().to_string()],
    })
    .map_err(|err| MessageError::Internal(format!("serialize members_removed: {err}")))?;
    insert_outbox_event(
        conn,
        NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: conversation_org_id,
            event_type: "conversation.members_removed",
            conversation_id,
            target: None,
            payload: removed_payload,
            timestamp_from_send_lock: false,
        },
    )
    .await
}
