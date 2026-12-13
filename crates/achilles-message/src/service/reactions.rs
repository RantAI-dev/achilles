//! Emoji reactions (`PUT` / `DELETE /v1/conversations/{id}/messages/{messageId}/reactions/{emoji}`).

use serde::Serialize;
use sqlx::Row;
use uuid::Uuid;

use super::MessageService;
use crate::archive::ensure_writable;
use crate::caller::Caller;
use crate::error::MessageError;
use crate::history_visibility::caller_cut;
use crate::hydrate::hydrate_one_message;
use crate::outbox::{NewOutboxEvent, insert_message_updated_event, insert_outbox_event};
use crate::queries::{
    active_direct_members, fetch_message_by_id, hydrate_reactions, is_ext_dm_send_allowed,
};
use crate::reactions::{MAX_DISTINCT_EMOJI_PER_MESSAGE, is_reaction_emoji};
use crate::types::{ConversationKind, ReactionSet, event_preview};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageReactedPayload {
    conversation_id: String,
    message_id: String,
    sender_id: String,
    recipient_id: String,
    preview: Option<String>,
    emoji: String,
}

impl MessageService {
    /// Checks conversation membership and message write eligibility (`404` unknown/non-member,
    /// `403` inactive `ext_dm` pair) before path `emoji` decoding/validation (decision 13a).
    pub async fn check_reaction_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<(), MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let (kind, _) = self
            .load_message_conversation_meta(caller, conversation_id, message_id)
            .await?;
        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        Ok(())
    }

    /// Adds `emoji` from `caller` to `message_id` (idempotent; no event or `rev` bump on repeat).
    pub async fn react(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
        emoji: &str,
    ) -> Result<ReactionSet, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let (kind, conv_org_id) = self
            .load_message_conversation_meta(caller, conversation_id, message_id)
            .await?;
        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        validate_reaction_emoji(emoji)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        // Decision 10: react locks the message row first (no counter lock needed), then re-checks
        // membership FOR SHARE (decision 10a) so a reaction cannot land after a leave commits.
        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;
        let msg_row = sqlx::query(
            "SELECT sender_id, kind, body, rev \
             FROM messages \
             WHERE conversation_id = $1 AND id = $2 AND seq > $3 AND thread_seq > $3 \
             FOR UPDATE",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(cut)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let sender_id: Uuid = msg_row.try_get("sender_id")?;
        let kind: String = msg_row.try_get("kind")?;
        let body: String = msg_row.try_get("body")?;
        let current_rev: i64 = msg_row.try_get("rev")?;

        let member_still_present = sqlx::query_scalar::<_, i32>(
            "SELECT 1 \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
               AND hidden_through_seq <= $4 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        // A rejoin since `cut` was read can raise the cut and hide the message: treat it as unknown.
        .bind(cut)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !member_still_present {
            return Err(MessageError::NotFound);
        }
        ensure_writable(&mut tx, conversation_id).await?;

        if kind == "system" {
            return Err(MessageError::Conflict(
                "System messages cannot be reacted to.",
            ));
        }

        let already_reacted = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS ( \
                 SELECT 1 FROM message_reactions \
                 WHERE message_id = $1 AND user_id = $2 AND emoji = $3 \
             )",
        )
        .bind(message_id)
        .bind(caller.user_id)
        .bind(emoji)
        .fetch_one(&mut *tx)
        .await?;

        if already_reacted {
            let mut rxn_map = hydrate_reactions(&mut *tx, &[message_id]).await?;
            tx.commit().await?;
            return Ok(ReactionSet {
                message_id,
                reactions: rxn_map.remove(&message_id).unwrap_or_default(),
                rev: current_rev,
            });
        }

        let distinct_emojis: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT emoji FROM message_reactions WHERE message_id = $1",
        )
        .bind(message_id)
        .fetch_all(&mut *tx)
        .await?;

        if !distinct_emojis.iter().any(|e| e == emoji)
            && distinct_emojis.len() >= MAX_DISTINCT_EMOJI_PER_MESSAGE
        {
            return Err(MessageError::Conflict(
                "Messages can have at most 20 distinct reaction emoji.",
            ));
        }

        sqlx::query(
            "INSERT INTO message_reactions (id, message_id, conversation_id, org_id, user_id, emoji) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(Uuid::now_v7())
        .bind(message_id)
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(emoji)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE messages \
             SET rev = rev + 1, updated_at = clock_timestamp() \
             WHERE id = $1",
        )
        .bind(message_id)
        .execute(&mut *tx)
        .await?;

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let raw = fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;
        let message = hydrate_one_message(&mut tx, raw, cut).await?;

        insert_message_updated_event(&mut tx, conv_org_id, conversation_id, &message, true).await?;

        if sender_id != caller.user_id {
            let active = active_direct_members(&mut tx, conversation_id).await?;
            if let Some((author_org_id, _)) = active.into_iter().find(|(_, uid)| *uid == sender_id)
            {
                let payload = serde_json::to_value(MessageReactedPayload {
                    conversation_id: conversation_id.hyphenated().to_string(),
                    message_id: message_id.hyphenated().to_string(),
                    sender_id: caller.user_id.hyphenated().to_string(),
                    recipient_id: sender_id.hyphenated().to_string(),
                    preview: event_preview(&body),
                    emoji: emoji.to_owned(),
                })
                .map_err(|err| {
                    MessageError::Internal(format!("serialize message.reacted: {err}"))
                })?;

                insert_outbox_event(
                    &mut tx,
                    NewOutboxEvent {
                        id: Uuid::now_v7(),
                        org_id: conv_org_id,
                        event_type: "message.reacted",
                        conversation_id,
                        target: Some((author_org_id, sender_id)),
                        payload,
                        timestamp_from_send_lock: true,
                    },
                )
                .await?;
            }
        }

        tx.commit().await?;
        self.notify.notify_one();

        Ok(ReactionSet {
            message_id,
            reactions: message.reactions,
            rev: message.rev,
        })
    }

    /// Removes `emoji` from `caller` on `message_id` (idempotent; no event or `rev` bump when absent).
    pub async fn unreact(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
        emoji: &str,
    ) -> Result<ReactionSet, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let (kind, conv_org_id) = self
            .load_message_conversation_meta(caller, conversation_id, message_id)
            .await?;
        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        validate_reaction_emoji(emoji)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let msg_row = sqlx::query(
            "SELECT kind, rev \
             FROM messages \
             WHERE conversation_id = $1 AND id = $2 AND seq > $3 AND thread_seq > $3 \
             FOR UPDATE",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(cut)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let kind: String = msg_row.try_get("kind")?;
        let current_rev: i64 = msg_row.try_get("rev")?;

        let member_still_present = sqlx::query_scalar::<_, i32>(
            "SELECT 1 \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
               AND hidden_through_seq <= $4 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        // A rejoin since `cut` was read can raise the cut and hide the message: treat it as unknown.
        .bind(cut)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !member_still_present {
            return Err(MessageError::NotFound);
        }
        ensure_writable(&mut tx, conversation_id).await?;

        if kind == "system" {
            return Err(MessageError::Conflict(
                "System messages cannot be reacted to.",
            ));
        }

        let deleted = sqlx::query(
            "DELETE FROM message_reactions \
             WHERE message_id = $1 AND user_id = $2 AND emoji = $3",
        )
        .bind(message_id)
        .bind(caller.user_id)
        .bind(emoji)
        .execute(&mut *tx)
        .await?;

        if deleted.rows_affected() == 0 {
            let mut rxn_map = hydrate_reactions(&mut *tx, &[message_id]).await?;
            tx.commit().await?;
            return Ok(ReactionSet {
                message_id,
                reactions: rxn_map.remove(&message_id).unwrap_or_default(),
                rev: current_rev,
            });
        }

        sqlx::query(
            "UPDATE messages \
             SET rev = rev + 1, updated_at = clock_timestamp() \
             WHERE id = $1",
        )
        .bind(message_id)
        .execute(&mut *tx)
        .await?;

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let raw = fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;
        let message = hydrate_one_message(&mut tx, raw, cut).await?;

        insert_message_updated_event(&mut tx, conv_org_id, conversation_id, &message, true).await?;

        tx.commit().await?;
        self.notify.notify_one();

        Ok(ReactionSet {
            message_id,
            reactions: message.reactions,
            rev: message.rev,
        })
    }

    /// The message's conversation kind and org. A message the caller's cut hides answers `404`
    /// here, before any later check could tell it apart from an unknown id (W2-13).
    pub(super) async fn load_message_conversation_meta(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<(ConversationKind, Option<Uuid>), MessageError> {
        let row = sqlx::query_as::<_, (String, Option<Uuid>)>(
            "SELECT c.kind, c.org_id \
             FROM messages m \
             JOIN conversations c ON c.id = m.conversation_id \
             JOIN conversation_members cm \
               ON cm.conversation_id = m.conversation_id \
              AND cm.org_id = $3 \
              AND cm.user_id = $4 \
             WHERE m.conversation_id = $1 AND m.id = $2 \
               AND m.seq > cm.hidden_through_seq \
               AND m.thread_seq > cm.hidden_through_seq",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MessageError::NotFound)?;

        let kind = ConversationKind::parse(&row.0)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {}", row.0)))?;
        Ok((kind, row.1))
    }
}

fn validate_reaction_emoji(emoji: &str) -> Result<(), MessageError> {
    if is_reaction_emoji(emoji) {
        Ok(())
    } else {
        Err(MessageError::field(
            "emoji",
            "invalid",
            "Use a supported reaction emoji.",
        ))
    }
}
