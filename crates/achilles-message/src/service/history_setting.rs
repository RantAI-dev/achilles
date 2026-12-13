//! The group setting "new members can see chat history" (`PATCH /v1/conversations/{id}/settings`,
//! docs/chat.md "W2-13 additions"). Turning it on resets every cut to 0 in the same transaction;
//! turning it off writes no roster row, so members present at the last "on" keep their history.

use achilles_audit::{AuditEvent, Outcome};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::MessageService;
use super::roles::caller_roster_entry;
use super::system_messages::lock_channel_counter;
use crate::archive::ensure_writable;
use crate::caller::Caller;
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::queries::fetch_conversation;
use crate::role_queries::lock_roster;
use crate::roles::GroupRole;
use crate::types::{Conversation, ConversationKind};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryVisibilityChangedPayload {
    conversation_id: String,
    history_visible_to_new_members: bool,
    changed_by: String,
}

impl MessageService {
    /// Sets the history setting. Returns the caller's view of the conversation.
    pub async fn set_history_visibility(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        value: bool,
    ) -> Result<Conversation, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        let (kind, conv_org_id) = self
            .load_conversation_meta(&self.pool, caller, conversation_id)
            .await?;
        if kind != ConversationKind::Channel {
            return Err(MessageError::Conflict(
                "The chat history setting only applies to channels.",
            ));
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // Lock order (docs/chat.md): the channel counter, then the roster in id order, then the
        // conversation row. Every join takes the counter first, so a join is ordered against this.
        lock_channel_counter(&mut tx, conversation_id).await?;
        lock_roster(&mut tx, conversation_id).await?;
        let caller_entry = caller_roster_entry(&mut tx, caller, conversation_id).await?;
        if !matches!(caller_entry.role, GroupRole::Owner | GroupRole::Admin) {
            return Err(MessageError::PermissionDenied);
        }
        ensure_writable(&mut tx, conversation_id).await?;

        let current = sqlx::query_scalar::<_, bool>(
            "SELECT history_visible_to_new_members FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;

        if current != value {
            sqlx::query(
                "UPDATE conversations \
                 SET history_visible_to_new_members = $2, updated_at = clock_timestamp() \
                 WHERE id = $1",
            )
            .bind(conversation_id)
            .bind(value)
            .execute(&mut *tx)
            .await?;

            if value {
                // Full history for everyone: the cut is what a join or an "off" left behind.
                sqlx::query(
                    "UPDATE conversation_members \
                     SET hidden_through_seq = 0, updated_at = clock_timestamp() \
                     WHERE conversation_id = $1 AND hidden_through_seq > 0",
                )
                .bind(conversation_id)
                .execute(&mut *tx)
                .await?;
            }

            achilles_audit::record(
                &mut tx,
                &AuditEvent {
                    org_id: Some(caller.org_id),
                    actor: caller.actor()?,
                    request_id: caller.request_id.clone(),
                    action: "conversation.history_visibility_changed".to_owned(),
                    object_type: Some("conversation".to_owned()),
                    object_id: Some(conversation_id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({
                        "conversationId": conversation_id.hyphenated().to_string(),
                        "from": current,
                        "to": value,
                    }),
                },
            )
            .await?;

            let payload = serde_json::to_value(HistoryVisibilityChangedPayload {
                conversation_id: conversation_id.hyphenated().to_string(),
                history_visible_to_new_members: value,
                changed_by: caller.user_id.hyphenated().to_string(),
            })
            .map_err(|err| {
                MessageError::Internal(format!("serialize history_visibility_changed: {err}"))
            })?;
            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.history_visibility_changed",
                    conversation_id,
                    target: None,
                    payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        }

        let conv = fetch_conversation(&mut *tx, conversation_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        tx.commit().await?;
        if current != value {
            self.notify.notify_one();
        }
        Ok(self.attach_active_call_after_write(caller, conv).await)
    }
}
