//! Leaving a channel conversation (`POST /v1/conversations/{id}/leave`).

use achilles_audit::{AuditEvent, Outcome};
use achilles_perm::{PgTupleWriter, Subject, SubjectType, Tuple, TupleSubject};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::{MessageService, conversation_object_ref, member_relation};
use crate::caller::Caller;
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::types::ConversationKind;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationLeftPayload {
    conversation_id: String,
    reason: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MembersRemovedPayload {
    conversation_id: String,
    user_ids: Vec<String>,
}

impl MessageService {
    /// Removes the caller from a `channel` conversation in one transaction, keeping the
    /// conversation and its messages intact.
    pub async fn leave_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.require_member(caller, conversation_id).await?;

        let mut tx = self.pool.begin().await?;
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

        let meta = sqlx::query_as::<_, (String, Option<Uuid>)>(
            "SELECT c.kind, c.org_id \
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

        let conv_id_str = conversation_id.hyphenated().to_string();
        let left_payload = serde_json::to_value(ConversationLeftPayload {
            conversation_id: conv_id_str.clone(),
            reason: "left",
        })
        .map_err(|err| MessageError::Internal(format!("serialize conversation.left: {err}")))?;

        insert_outbox_event(
            &mut tx,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "conversation.left",
                conversation_id,
                target: Some((caller.org_id, caller.user_id)),
                payload: left_payload,
                timestamp_from_send_lock: false,
            },
        )
        .await?;

        let removed_payload = serde_json::to_value(MembersRemovedPayload {
            conversation_id: conv_id_str,
            user_ids: vec![caller.user_id.hyphenated().to_string()],
        })
        .map_err(|err| MessageError::Internal(format!("serialize members_removed: {err}")))?;

        insert_outbox_event(
            &mut tx,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "conversation.members_removed",
                conversation_id,
                target: None,
                payload: removed_payload,
                timestamp_from_send_lock: false,
            },
        )
        .await?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }
}
