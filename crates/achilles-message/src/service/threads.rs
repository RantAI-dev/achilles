//! Thread replies: root validation/update on send, single-message fetch, and reply paging.

use std::collections::HashSet;

use serde::Serialize;
use sqlx::PgConnection;
use uuid::Uuid;

use super::MessageService;
use crate::caller::Caller;
use crate::cursor::{MessageDirection, encode_cursor};
use crate::cursor_w2::{ReplyCursor, parse_reply_page};
use crate::error::MessageError;
use crate::history_visibility::caller_cut;
use crate::hydrate::{hydrate_one_message, hydrate_page_messages};
use crate::outbox::{NewOutboxEvent, insert_message_updated_event, insert_outbox_event};
use crate::queries::{
    active_direct_members, fetch_message_by_id, fetch_reply_rows, parse_raw_message_row,
};
use crate::types::{Message, MessageListParams, Page, event_preview};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageRepliedPayload {
    conversation_id: String,
    message_id: String,
    sender_id: String,
    recipient_id: String,
    preview: Option<String>,
    thread_root_id: String,
}

/// Locks the reply target `FOR UPDATE` (after the conversation counter lock and before the
/// idempotency lookup) and verifies it is a top-level message in `conversation_id`.
pub(crate) async fn lock_and_validate_root(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    root_id: Uuid,
    cut: i64,
) -> Result<(), MessageError> {
    // A root the sender's cut hides reads as unknown, so a reply to it is refused (W2-13).
    let row = sqlx::query_as::<_, (Option<Uuid>, String)>(
        "SELECT thread_root_id, kind \
         FROM messages \
         WHERE conversation_id = $1 AND id = $2 AND seq > $3 AND thread_seq > $3 \
         FOR UPDATE",
    )
    .bind(conversation_id)
    .bind(root_id)
    .bind(cut)
    .fetch_optional(&mut *conn)
    .await?;

    match row {
        None => Err(MessageError::field(
            "/threadRootId",
            "invalid",
            "Reply target must be a top-level message in this conversation.",
        )),
        Some((_, kind)) if kind == "system" => Err(MessageError::field(
            "/threadRootId",
            "invalid",
            "Cannot reply to a system message.",
        )),
        Some((Some(_), _)) => Err(MessageError::field(
            "/threadRootId",
            "invalid",
            "Cannot reply to a reply.",
        )),
        Some((None, _)) => Ok(()),
    }
}

/// Updates the locked root's `reply_count`, `last_reply_at` (set to the reply's exact
/// `created_at`), and `rev`, returning the hydrated root [`Message`]. Must run before the
/// caller's `conversation_members` lock/update (decision 10).
pub(crate) async fn apply_reply(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    root_id: Uuid,
    reply_id: Uuid,
) -> Result<Message, MessageError> {
    let row = sqlx::query(
        "UPDATE messages root \
         SET reply_count = root.reply_count + 1, \
             last_reply_at = reply.created_at, \
             rev = root.rev + 1, \
             updated_at = clock_timestamp() \
         FROM messages reply \
         WHERE root.id = $1 \
           AND root.conversation_id = $2 \
           AND reply.id = $3 \
         RETURNING root.id, root.conversation_id, root.seq, root.sender_id, root.kind, root.body, \
                   to_char(root.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                   root.thread_root_id, \
                   root.reply_count::bigint AS reply_count, \
                   to_char(root.last_reply_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS last_reply_at, \
                   to_char(root.pinned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS pinned_at, \
                   root.pinned_by, \
                   root.mention_user_ids, \
                   root.mention_group_ids, \
                   root.has_mention_all, \
                   to_char(root.buzzed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS buzzed_at, \
                   root.rev, \
                   root.reply_to_message_id, \
                   root.payload",
    )
    .bind(root_id)
    .bind(conversation_id)
    .bind(reply_id)
    .fetch_one(&mut *conn)
    .await?;

    let raw = parse_raw_message_row(&row)?;
    // The root is hydrated only for its outbox payload, which renders quotes with no cut.
    hydrate_one_message(conn, raw, 0).await
}

/// Emits `message.updated` for the root (after `message.created`) and targeted `message.replied`
/// rows for the root author and distinct earlier repliers (excluding the sender), filtered at
/// write time by [`active_direct_members`].
pub(crate) async fn emit_reply_events(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    conv_org_id: Option<Uuid>,
    updated_root: &Message,
    reply_id: Uuid,
    reply_body: &str,
) -> Result<(), MessageError> {
    insert_message_updated_event(conn, conv_org_id, conversation_id, updated_root, true).await?;

    let candidate_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT sender_id \
         FROM messages \
         WHERE conversation_id = $1 \
           AND (id = $2 OR (thread_root_id = $2 AND id <> $3)) \
           AND sender_id <> $4",
    )
    .bind(conversation_id)
    .bind(updated_root.id)
    .bind(reply_id)
    .bind(caller.user_id)
    .fetch_all(&mut *conn)
    .await?;

    if candidate_ids.is_empty() {
        return Ok(());
    }

    let candidates: HashSet<Uuid> = candidate_ids.into_iter().collect();
    let active_members = active_direct_members(conn, conversation_id).await?;
    let conv_id_str = conversation_id.hyphenated().to_string();
    let msg_id_str = reply_id.hyphenated().to_string();
    let sender_id_str = caller.user_id.hyphenated().to_string();
    let root_id_str = updated_root.id.hyphenated().to_string();
    let preview = event_preview(reply_body);

    for (target_org_id, recipient_id) in active_members {
        if !candidates.contains(&recipient_id) {
            continue;
        }
        let payload = serde_json::to_value(MessageRepliedPayload {
            conversation_id: conv_id_str.clone(),
            message_id: msg_id_str.clone(),
            sender_id: sender_id_str.clone(),
            recipient_id: recipient_id.hyphenated().to_string(),
            preview: preview.clone(),
            thread_root_id: root_id_str.clone(),
        })
        .map_err(|err| MessageError::Internal(format!("serialize message.replied: {err}")))?;

        insert_outbox_event(
            conn,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "message.replied",
                conversation_id,
                target: Some((target_org_id, recipient_id)),
                payload,
                timestamp_from_send_lock: true,
            },
        )
        .await?;
    }

    Ok(())
}

impl MessageService {
    /// Fetches a single message in `conversation_id`, returning `404` when missing or in another
    /// conversation.
    pub async fn get_message(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<Message, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;

        if message_id.is_nil() {
            return Err(MessageError::NotFound);
        }

        let cut = caller_cut(&self.pool, conversation_id, caller).await?;

        let row = fetch_message_by_id(&self.pool, conversation_id, message_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;

        let mut conn = self.pool.acquire().await?;
        let mut msgs = hydrate_page_messages(&mut conn, vec![row], cut).await?;
        msgs.pop()
            .ok_or_else(|| MessageError::Internal("hydrated message missing".to_owned()))
    }

    /// Pages replies to `root_id`, always ascending by `seq`. Rejects a reply id with `400` on
    /// `messageId`.
    pub async fn list_replies(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        root_id: Uuid,
        params: &MessageListParams,
    ) -> Result<Page<Message>, MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await?;

        if root_id.is_nil() {
            return Err(MessageError::NotFound);
        }

        let cut = caller_cut(&self.pool, conversation_id, caller).await?;

        let root = fetch_message_by_id(&self.pool, conversation_id, root_id, cut)
            .await?
            .ok_or(MessageError::NotFound)?;
        if root.thread_root_id.is_some() {
            return Err(MessageError::field(
                "messageId",
                "invalid",
                "Replies can only be listed for a top-level message.",
            ));
        }

        let page = parse_reply_page(conversation_id, root_id, params)?;
        let fetch_limit = i64::from(page.limit) + 1;
        let ascending = page.direction == MessageDirection::Forward;

        let mut rows = fetch_reply_rows(
            &self.pool,
            conversation_id,
            root_id,
            ascending,
            page.seq,
            fetch_limit,
            cut,
        )
        .await?;

        let limit_usize = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let has_more = rows.len() > limit_usize;
        if has_more {
            rows.truncate(limit_usize);
        }
        if !ascending {
            rows.reverse();
        }

        let mut conn = self.pool.acquire().await?;
        let data = hydrate_page_messages(&mut conn, rows, cut).await?;

        let next_cursor = if has_more {
            let anchor = match page.direction {
                MessageDirection::Forward => data.last().map(|m| m.seq),
                MessageDirection::Backward => data.first().map(|m| m.seq),
            };
            anchor
                .map(|seq| {
                    encode_cursor(&ReplyCursor {
                        v: 1,
                        cid: conversation_id,
                        rid: root_id,
                        dir: page.direction,
                        seq,
                    })
                })
                .transpose()?
        } else {
            None
        };

        Ok(Page { data, next_cursor })
    }
}
