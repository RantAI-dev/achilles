//! Thread replies (`chat_thread_reply`). In a channel, `message.replied` notifies the root's author
//! and earlier repliers. In a DM, the reply's `message.created` does it (see `chat_source.rs`).

use achilles_message::{ConversationKind, roster};
use achilles_notify::{Draft, Recipient, SourceAction, SourceError, SourceEvent, TargetRef};
use serde::Deserialize;
use sqlx::PgConnection;
use uuid::Uuid;

use super::chat_source::{event_recipient, map_message_error, parse_payload, read_covers};
use super::preview::event_preview;

/// One reply as a recipient sees it: the thread it belongs to, its seq and its preview.
pub(super) struct ThreadReply {
    pub conversation_id: Uuid,
    pub root_id: Uuid,
    pub sender_id: Uuid,
    pub seq: i64,
    pub preview: Option<String>,
}

/// One `chat_thread_reply` draft. The group is the thread, so a later reply bumps the same row.
pub(super) fn thread_reply_draft(recipient: Recipient, reply: &ThreadReply) -> SourceAction {
    SourceAction::Notify(Draft {
        recipient,
        kind: "chat_thread_reply",
        actor_id: Some(reply.sender_id),
        target: TargetRef {
            target_type: "message".to_owned(),
            id: reply.root_id,
            parent_id: Some(reply.conversation_id),
        },
        preview: reply.preview.clone(),
        group_key: Some(format!("thread:{}", reply.root_id)),
        group_seq: Some(reply.seq),
        once: false,
    })
}

/// True when the transaction of `event_id` also wrote one of `event_types` for `recipient_id` on
/// `message_id`. The producer writes the id lower-case and hyphenated, which is Uuid's display form.
/// Mention outranks a quote, and a quote outranks a thread reply (docs/notifications.md).
pub(super) async fn targeted_in_same_tx(
    conn: &mut PgConnection,
    event_id: Uuid,
    recipient_id: Uuid,
    message_id: Uuid,
    event_types: &[&str],
) -> Result<bool, SourceError> {
    let types: Vec<String> = event_types.iter().map(|t| (*t).to_owned()).collect();
    sqlx::query_scalar(
        "SELECT EXISTS (\
           SELECT 1 FROM outbox_events m \
           JOIN outbox_events e ON e.id = $1 AND m.tx_id = e.tx_id \
           WHERE m.event_type = ANY($4) \
             AND m.target_user_id = $2 \
             AND m.payload->>'messageId' = $3)",
    )
    .bind(event_id)
    .bind(recipient_id)
    .bind(message_id.to_string())
    .bind(types)
    .fetch_one(conn)
    .await
    .map_err(SourceError::from)
}

/// True when the same transaction wrote `message.mentioned` for `recipient_id` on `message_id`.
pub(super) async fn mentioned_in_same_tx(
    conn: &mut PgConnection,
    event_id: Uuid,
    recipient_id: Uuid,
    message_id: Uuid,
) -> Result<bool, SourceError> {
    targeted_in_same_tx(
        conn,
        event_id,
        recipient_id,
        message_id,
        &["message.mentioned"],
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageRepliedPayload {
    conversation_id: Uuid,
    message_id: Uuid,
    sender_id: Uuid,
    recipient_id: Uuid,
    #[serde(default)]
    preview: Option<String>,
    thread_root_id: Uuid,
}

/// `message.replied` in a channel: one draft for the event's target. A DM makes nothing here.
pub(super) async fn on_message_replied(
    conn: &mut PgConnection,
    event: &SourceEvent<'_>,
) -> Result<Vec<SourceAction>, SourceError> {
    let payload: MessageRepliedPayload = parse_payload(event)?;
    let recipient = event_recipient(event, payload.recipient_id)?;

    let kind = roster::conversation_kind(&mut *conn, payload.conversation_id)
        .await
        .map_err(map_message_error)?;
    if matches!(kind, Some(ConversationKind::Dm | ConversationKind::ExtDm)) {
        return Ok(Vec::new());
    }
    // Mention and quote both outrank the thread reply in the same transaction (W2-17).
    if targeted_in_same_tx(
        &mut *conn,
        event.id,
        recipient.user_id,
        payload.message_id,
        &["message.mentioned", "message.quoted"],
    )
    .await?
    {
        return Ok(Vec::new());
    }

    let seq: i64 = sqlx::query_scalar("SELECT seq FROM messages WHERE id = $1")
        .bind(payload.message_id)
        .fetch_one(&mut *conn)
        .await?;
    let retry = achilles_notify::is_retry(&mut *conn, event.id)
        .await
        .map_err(|err| SourceError::Other(err.to_string()))?;
    if retry && read_covers(&mut *conn, payload.conversation_id, recipient.user_id, seq).await? {
        return Ok(Vec::new());
    }
    let preview = event_preview(conn, payload.preview.as_deref(), payload.message_id).await?;

    let reply = ThreadReply {
        conversation_id: payload.conversation_id,
        root_id: payload.thread_root_id,
        sender_id: payload.sender_id,
        seq,
        preview,
    };
    Ok(vec![thread_reply_draft(recipient, &reply)])
}
