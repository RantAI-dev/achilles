//! Read cursor updates (`PUT /v1/conversations/{id}/read`) and seed cursor helpers.

use serde::Serialize;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use super::MessageService;
use crate::caller::Caller;
use crate::error::MessageError;
use crate::history_visibility::unread_count;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::types::ReadState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationReadPayload {
    conversation_id: String,
    last_read_seq: i64,
    unread_count: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationMemberReadPayload {
    conversation_id: String,
    user_id: String,
    last_read_seq: i64,
}

impl MessageService {
    /// Advances the caller's read cursor monotonically, clamped to `lastSeq`.
    pub async fn mark_read(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        last_read_seq: i64,
    ) -> Result<ReadState, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;

        if last_read_seq < 0 {
            return Err(MessageError::field(
                "/lastReadSeq",
                "invalid",
                "lastReadSeq must be a non-negative integer.",
            ));
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (current, cut) = sqlx::query_as::<_, (i64, i64)>(
            "SELECT last_read_seq, hidden_through_seq \
             FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR UPDATE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let (last_seq, conv_org_id) = sqlx::query_as::<_, (i64, Option<Uuid>)>(
            "SELECT COALESCE(ccc.last_seq, 0), c.org_id \
             FROM conversations c \
             LEFT JOIN chat_channel_counters ccc ON ccc.conversation_id = c.id \
             WHERE c.id = $1",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;

        let target = last_read_seq.min(last_seq);
        let next_seq = current.max(target);
        let unread_count = unread_count(&mut *tx, conversation_id, last_seq, next_seq, cut).await?;
        let moved = next_seq > current;

        if moved {
            sqlx::query(
                "UPDATE conversation_members \
                 SET last_read_seq = $4, updated_at = now() \
                 WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
            )
            .bind(conversation_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(next_seq)
            .execute(&mut *tx)
            .await?;

            let conv_id_str = conversation_id.hyphenated().to_string();
            let read_payload = serde_json::to_value(ConversationReadPayload {
                conversation_id: conv_id_str.clone(),
                last_read_seq: next_seq,
                unread_count,
            })
            .map_err(|err| MessageError::Internal(format!("serialize conversation.read: {err}")))?;

            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.read",
                    conversation_id,
                    target: Some((caller.org_id, caller.user_id)),
                    payload: read_payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;

            let member_read_payload = serde_json::to_value(ConversationMemberReadPayload {
                conversation_id: conv_id_str,
                user_id: caller.user_id.hyphenated().to_string(),
                last_read_seq: next_seq,
            })
            .map_err(|err| {
                MessageError::Internal(format!("serialize conversation.member_read: {err}"))
            })?;

            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.member_read",
                    conversation_id,
                    target: None,
                    payload: member_read_payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        }

        tx.commit().await?;
        if moved {
            self.notify.notify_one();
        }

        Ok(ReadState {
            conversation_id,
            last_read_seq: next_seq,
            unread_count,
        })
    }

    /// Seed-only setter: writes `last_read_seq` directly without `GREATEST` or emitting an outbox
    /// row (decision 13).
    pub async fn seed_set_last_read_seq(
        &self,
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
        last_read_seq: i64,
    ) -> Result<(), MessageError> {
        if last_read_seq < 0 {
            return Err(MessageError::field(
                "/lastReadSeq",
                "invalid",
                "lastReadSeq must be a non-negative integer.",
            ));
        }
        let result = sqlx::query(
            "UPDATE conversation_members \
             SET last_read_seq = $4, updated_at = now() \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
        )
        .bind(conversation_id)
        .bind(org_id)
        .bind(user_id)
        .bind(last_read_seq)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Err(MessageError::NotFound);
        }
        Ok(())
    }

    /// Seed-only setter inside the caller's transaction: the same direct `last_read_seq` write
    /// without `GREATEST` or an outbox row (decision 13).
    pub async fn seed_set_last_read_seq_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
        last_read_seq: i64,
    ) -> Result<(), MessageError> {
        if last_read_seq < 0 {
            return Err(MessageError::field(
                "/lastReadSeq",
                "invalid",
                "lastReadSeq must be a non-negative integer.",
            ));
        }
        let result = sqlx::query(
            "UPDATE conversation_members \
             SET last_read_seq = $4, updated_at = now() \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
        )
        .bind(conversation_id)
        .bind(org_id)
        .bind(user_id)
        .bind(last_read_seq)
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() == 0 {
            return Err(MessageError::NotFound);
        }
        Ok(())
    }

    /// Seed-only helper inside the caller's transaction: marks exactly the given outbox rows —
    /// the ids this seed run produced — as `published`, so a live user's `pending` or `failed`
    /// row is never touched and the dispatcher never sees a seeded row pending (decision 13).
    pub async fn seed_mark_outbox_published_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        outbox_ids: &[Uuid],
    ) -> Result<(), MessageError> {
        if outbox_ids.is_empty() {
            return Ok(());
        }
        sqlx::query(
            "UPDATE outbox_events \
             SET status = 'published', published_at = COALESCE(published_at, now()), updated_at = now() \
             WHERE id = ANY($1) AND status <> 'published'",
        )
        .bind(outbox_ids)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }
}
