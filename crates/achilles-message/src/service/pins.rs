//! Message pinning (`PUT` / `DELETE /v1/conversations/{id}/messages/{messageId}/pin`, `GET .../pins`).

use achilles_audit::{AuditEvent, Outcome};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use super::MessageService;
use crate::archive::ensure_writable;
use crate::caller::Caller;
use crate::cursor::encode_cursor;
use crate::cursor_w2::{PinCursor, parse_pin_page};
use crate::error::MessageError;
use crate::history_visibility::caller_cut;
use crate::hydrate::{hydrate_one_message, hydrate_page_messages};
use crate::outbox::insert_message_updated_event;
use crate::queries::{fetch_message_by_id, fetch_pin_rows, is_ext_dm_send_allowed};
use crate::types::{ConversationKind, Message, Page};

/// Maximum number of pinned messages per conversation (docs/chat.md).
pub const MAX_PINS_PER_CONVERSATION: i64 = 100;

impl MessageService {
    /// Pins `message_id` in `conversation_id` (idempotent; no event or audit on repeat).
    pub async fn pin_message(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<Message, MessageError> {
        let conv_org_id = self
            .check_pin_write_access(caller, conversation_id, message_id)
            .await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        // Decision 10: pin takes the conversation counter lock first (to guard the 100-pin count),
        // then the message row, then re-checks membership FOR SHARE (decision 10a).
        let counter_exists = sqlx::query_scalar::<_, i64>(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if counter_exists.is_none() {
            return Err(MessageError::NotFound);
        }

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let msg_row = sqlx::query(
            "SELECT kind, thread_root_id, pinned_at IS NOT NULL AS is_pinned \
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
        let thread_root_id: Option<Uuid> = msg_row.try_get("thread_root_id")?;
        let is_pinned: bool = msg_row.try_get("is_pinned")?;

        let member_still_present = sqlx::query_scalar::<_, i32>(
            "SELECT 1 \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !member_still_present {
            return Err(MessageError::NotFound);
        }
        ensure_writable(&mut tx, conversation_id).await?;

        if kind == "system" {
            return Err(MessageError::Conflict("System messages cannot be pinned."));
        }
        if thread_root_id.is_some() {
            return Err(MessageError::Conflict("Replies cannot be pinned."));
        }

        if is_pinned {
            let cut = caller_cut(&mut *tx, conversation_id, caller).await?;
            let raw = fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
                .await?
                .ok_or(MessageError::NotFound)?;
            let message = hydrate_one_message(&mut tx, raw, cut).await?;
            tx.commit().await?;
            return Ok(message);
        }

        let pin_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::bigint \
             FROM messages \
             WHERE conversation_id = $1 AND pinned_at IS NOT NULL",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;

        if pin_count >= MAX_PINS_PER_CONVERSATION {
            return Err(MessageError::Conflict(
                "Conversations can have at most 100 pinned messages.",
            ));
        }

        sqlx::query(
            "UPDATE messages \
             SET pinned_at = clock_timestamp(), \
                 pinned_by = $2, \
                 rev = rev + 1, \
                 updated_at = clock_timestamp() \
             WHERE id = $1",
        )
        .bind(message_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let raw = fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;
        let message = hydrate_one_message(&mut tx, raw, cut).await?;

        record_pin_audit(
            &mut tx,
            caller,
            conversation_id,
            message_id,
            "message.pinned",
        )
        .await?;
        insert_message_updated_event(&mut tx, conv_org_id, conversation_id, &message, true).await?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(message)
    }

    /// Unpins `message_id` in `conversation_id` (idempotent; no event or audit when unpinned).
    pub async fn unpin_message(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<Message, MessageError> {
        let conv_org_id = self
            .check_pin_write_access(caller, conversation_id, message_id)
            .await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        let counter_exists = sqlx::query_scalar::<_, i64>(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if counter_exists.is_none() {
            return Err(MessageError::NotFound);
        }

        let cut = caller_cut(&mut *tx, conversation_id, caller).await?;

        let msg_row = sqlx::query(
            "SELECT kind, pinned_at IS NOT NULL AS is_pinned \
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
        let is_pinned: bool = msg_row.try_get("is_pinned")?;

        let member_still_present = sqlx::query_scalar::<_, i32>(
            "SELECT 1 \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        if !member_still_present {
            return Err(MessageError::NotFound);
        }
        ensure_writable(&mut tx, conversation_id).await?;

        if kind == "system" {
            return Err(MessageError::Conflict("System messages cannot be pinned."));
        }

        if !is_pinned {
            let cut = caller_cut(&mut *tx, conversation_id, caller).await?;
            let raw = fetch_message_by_id(&mut *tx, conversation_id, message_id, cut)
                .await?
                .ok_or(MessageError::NotFound)?;
            let message = hydrate_one_message(&mut tx, raw, cut).await?;
            tx.commit().await?;
            return Ok(message);
        }

        sqlx::query(
            "UPDATE messages \
             SET pinned_at = NULL, \
                 pinned_by = NULL, \
                 rev = rev + 1, \
                 updated_at = clock_timestamp() \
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

        record_pin_audit(
            &mut tx,
            caller,
            conversation_id,
            message_id,
            "message.unpinned",
        )
        .await?;
        insert_message_updated_event(&mut tx, conv_org_id, conversation_id, &message, true).await?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(message)
    }

    /// Lists pinned messages in `conversation_id`, ordered by `pinnedAt` desc then `id` desc.
    pub async fn list_pins(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<Message>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;

        let page = parse_pin_page(conversation_id, limit, cursor)?;
        let fetch_limit = i64::from(page.limit) + 1;

        let cut = caller_cut(&self.pool, conversation_id, caller).await?;
        let mut rows = fetch_pin_rows(
            &self.pool,
            conversation_id,
            page.cursor.as_ref(),
            fetch_limit,
            cut,
        )
        .await?;

        let limit_usize = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let has_more = rows.len() > limit_usize;
        if has_more {
            rows.truncate(limit_usize);
        }

        let last_pa = rows.last().map(|(_, pa)| pa.clone());
        let raw_rows = rows.into_iter().map(|(raw, _)| raw).collect();
        let mut conn = self.pool.acquire().await?;
        let data = hydrate_page_messages(&mut conn, raw_rows, cut).await?;

        let next_cursor = if has_more {
            match (data.last(), last_pa) {
                (Some(last), Some(pa)) => Some(encode_cursor(&PinCursor {
                    v: 1,
                    cid: conversation_id,
                    pa,
                    id: last.id,
                })?),
                _ => None,
            }
        } else {
            None
        };

        Ok(Page { data, next_cursor })
    }

    /// Validation order (decision 13a): membership -> message exists in conversation -> non-guest
    /// -> active ext_dm pair.
    async fn check_pin_write_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<Option<Uuid>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;
        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let (kind, conv_org_id) = self
            .load_message_conversation_meta(caller, conversation_id, message_id)
            .await?;
        if caller.is_guest() {
            return Err(MessageError::PermissionDenied);
        }
        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        Ok(conv_org_id)
    }
}

async fn record_pin_audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    conversation_id: Uuid,
    message_id: Uuid,
    action: &str,
) -> Result<(), MessageError> {
    achilles_audit::record(
        tx,
        &AuditEvent {
            org_id: Some(caller.org_id),
            actor: caller.actor()?,
            request_id: caller.request_id.clone(),
            action: action.to_owned(),
            object_type: Some("message".to_owned()),
            object_id: Some(message_id),
            outcome: Outcome::Succeeded,
            metadata: json!({
                "conversationId": conversation_id.hyphenated().to_string(),
                "messageId": message_id.hyphenated().to_string(),
            }),
        },
    )
    .await?;
    Ok(())
}
