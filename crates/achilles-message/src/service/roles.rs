//! Role changes and ownership transfer on a channel: `PATCH /v1/conversations/{id}/members/{userId}`
//! and `POST /v1/conversations/{id}/transfer-ownership`.

use achilles_audit::{AuditEvent, Outcome};
use serde::Serialize;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::MessageService;
use crate::caller::Caller;
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::ownership::{HandoverReason, OwnerHandover, record_owner_handover};
use crate::queries::list_members_page;
use crate::role_queries::{fetch_roster_entry, lock_member_status, lock_roster, set_role};
use crate::roles::{GroupRole, RosterEntry};
use crate::types::{ConversationKind, Member};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MemberRoleChangedPayload {
    conversation_id: String,
    user_id: String,
    role: &'static str,
}

impl MessageService {
    /// Checks membership and that the conversation is a channel, before any role rule runs.
    /// Returns the channel's org id.
    pub(super) async fn require_channel(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<Option<Uuid>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        let (kind, conv_org_id) = self
            .load_conversation_meta(&self.pool, caller, conversation_id)
            .await?;
        if kind != ConversationKind::Channel {
            return Err(MessageError::Conflict("Roles only apply to channels."));
        }
        Ok(conv_org_id)
    }

    /// Sets a member's role to `admin` or `member`. Only the owner may change roles.
    pub async fn set_member_role(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
        role: GroupRole,
    ) -> Result<Member, MessageError> {
        let conv_org_id = self.require_channel(caller, conversation_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_member_status(&mut tx, conversation_id, target_user_id).await?;
        lock_roster(&mut tx, conversation_id).await?;
        let caller_entry = caller_roster_entry(&mut tx, caller, conversation_id).await?;
        if caller_entry.role != GroupRole::Owner {
            return Err(MessageError::PermissionDenied);
        }
        let target = fetch_roster_entry(&mut tx, conversation_id, target_user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        if target.user_id == caller.user_id {
            return Err(MessageError::Conflict(
                "Use transfer-ownership to hand over the channel, or leave it.",
            ));
        }
        if role == GroupRole::Admin && !target.is_eligible() {
            return Err(MessageError::Conflict(
                "Only an active internal member who is not a guest can be an admin.",
            ));
        }

        let mut wrote = false;
        if target.role != role {
            set_role(&mut tx, conversation_id, target.user_id, role).await?;
            achilles_audit::record(
                &mut tx,
                &AuditEvent {
                    org_id: Some(caller.org_id),
                    actor: caller.actor()?,
                    request_id: caller.request_id.clone(),
                    action: "conversation.role_changed".to_owned(),
                    object_type: Some("conversation".to_owned()),
                    object_id: Some(conversation_id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({
                        "conversationId": conversation_id.hyphenated().to_string(),
                        "userId": target.user_id.hyphenated().to_string(),
                        "from": target.role.as_str(),
                        "to": role.as_str(),
                    }),
                },
            )
            .await?;

            let payload = serde_json::to_value(MemberRoleChangedPayload {
                conversation_id: conversation_id.hyphenated().to_string(),
                user_id: target.user_id.hyphenated().to_string(),
                role: role.as_str(),
            })
            .map_err(|err| {
                MessageError::Internal(format!("serialize member_role_changed: {err}"))
            })?;
            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.member_role_changed",
                    conversation_id,
                    target: None,
                    payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
            wrote = true;
        }

        let member = list_members_page(
            &mut *tx,
            conversation_id,
            caller.org_id,
            None,
            1,
            Some(target.user_id),
        )
        .await?
        .into_iter()
        .next()
        .map(|row| row.member)
        .ok_or(MessageError::NotFound)?;

        tx.commit().await?;
        if wrote {
            self.notify.notify_one();
        }
        Ok(member)
    }

    /// Hands channel ownership to an eligible member. The caller becomes an admin. Only the owner
    /// may transfer.
    pub async fn transfer_ownership(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(), MessageError> {
        let conv_org_id = self.require_channel(caller, conversation_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_member_status(&mut tx, conversation_id, target_user_id).await?;
        lock_roster(&mut tx, conversation_id).await?;
        let caller_entry = caller_roster_entry(&mut tx, caller, conversation_id).await?;
        if caller_entry.role != GroupRole::Owner {
            return Err(MessageError::PermissionDenied);
        }
        let target = fetch_roster_entry(&mut tx, conversation_id, target_user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        if target.user_id == caller.user_id {
            return Err(MessageError::Conflict("You already own this channel."));
        }
        if !target.is_eligible() {
            return Err(MessageError::Conflict(
                "Ownership can only move to an active internal member who is not a guest.",
            ));
        }

        // Demote the old owner before promoting the new one, so the one-owner index never sees two.
        set_role(&mut tx, conversation_id, caller.user_id, GroupRole::Admin).await?;
        set_role(&mut tx, conversation_id, target.user_id, GroupRole::Owner).await?;
        record_owner_handover(
            &mut tx,
            OwnerHandover {
                conversation_id,
                conversation_org_id: conv_org_id,
                from_user_id: caller.user_id,
                to_user_id: target.user_id,
                reason: HandoverReason::Manual,
                audit_org_id: caller.org_id,
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
            },
        )
        .await?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }
}

/// The caller's own roster row in the channel. `require_channel` has already proved membership.
pub(super) async fn caller_roster_entry(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
) -> Result<RosterEntry, MessageError> {
    fetch_roster_entry(conn, conversation_id, caller.user_id)
        .await?
        .ok_or(MessageError::NotFound)
}
