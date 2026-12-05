//! Reactions (`chat_reaction`): the author of a message hears about each reactor once per message.

use achilles_notify::{Draft, SourceAction, SourceError, SourceEvent, TargetRef, trim_preview};
use serde::Deserialize;
use sqlx::PgConnection;
use uuid::Uuid;

use super::chat_source::{event_recipient, parse_payload};
use super::preview::event_preview;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageReactedPayload {
    conversation_id: Uuid,
    message_id: Uuid,
    sender_id: Uuid,
    recipient_id: Uuid,
    #[serde(default)]
    preview: Option<String>,
    emoji: String,
}

/// `message.reacted`: one `once` draft for the message's author. The group is the reactor, so a
/// second reaction by the same person never adds a row.
pub(super) async fn on_message_reacted(
    conn: &mut PgConnection,
    event: &SourceEvent<'_>,
) -> Result<Vec<SourceAction>, SourceError> {
    let payload: MessageReactedPayload = parse_payload(event)?;
    let recipient = event_recipient(event, payload.recipient_id)?;

    let message_preview =
        event_preview(conn, payload.preview.as_deref(), payload.message_id).await?;
    let text = match message_preview {
        Some(text) => format!("{} {text}", payload.emoji),
        None => payload.emoji,
    };

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind: "chat_reaction",
        actor_id: Some(payload.sender_id),
        target: TargetRef {
            target_type: "message".to_owned(),
            id: payload.message_id,
            parent_id: Some(payload.conversation_id),
        },
        preview: trim_preview(&text),
        group_key: Some(format!(
            "reaction:{}:{}",
            payload.message_id, payload.sender_id
        )),
        group_seq: None,
        once: true,
    })])
}
