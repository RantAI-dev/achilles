//! Chat writes the calls module makes (W3-7, docs/calendar-meetings.md "Calls"): the `call_missed`, `call_declined` or
//! `call_ended` system message and the "Call ended" rewrite of a large-group call card. Both take a
//! bare connection, because the calls job handlers only get one, and neither touches the roster.

use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::error::MessageError;
use crate::hydrate::hydrate_one_message;
use crate::outbox::insert_message_updated_event;
use crate::queries::{check_payload_database_limit, fetch_message_by_id};
use crate::service::cards::{check_card_limits, stored_card};
use crate::service::system_messages::{display_name, write_system_message_in_tx};
use crate::types::{Message, SystemInfo, SystemMessageType};

/// Card type of the "Join call" card a non-ringing group call posts.
pub const CALL_CARD_TYPE: &str = "calls.call";
const CALL_ENDED_TEXT: &str = "Call ended";

/// A call's end, as the system message reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CallSystemMessage {
    pub conversation_id: Uuid,
    pub initiator_org_id: Uuid,
    pub initiator_id: Uuid,
    /// `"audio"` or `"video"`.
    pub media_kind: &'static str,
    pub outcome: CallOutcome,
}

/// How a call ended, which picks the system message type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CallOutcome {
    /// Ended unanswered: writes `call_missed`.
    Missed,
    /// The callee declined a direct call: writes `call_declined`.
    Declined,
    /// Answered: writes `call_ended` with the whole seconds from answer to end.
    Ended { duration_seconds: i64 },
}

/// Writes one `call_missed`, `call_declined` or `call_ended` system message on `conn`, which the caller's
/// transaction owns: locks and bumps the counter, inserts the row, moves
/// `conversations.last_message_at` and writes `message.created`. Never touches
/// `conversation_members`. Returns `None`, writing nothing, when the conversation is archived or
/// dissolved.
pub async fn insert_call_system_message(
    conn: &mut PgConnection,
    input: CallSystemMessage,
) -> Result<Option<Message>, MessageError> {
    let conv = sqlx::query(
        "SELECT org_id, archived_at IS NOT NULL AS archived, dissolved_at IS NOT NULL AS dissolved \
         FROM conversations \
         WHERE id = $1 \
         FOR SHARE",
    )
    .bind(input.conversation_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = conv else {
        return Ok(None);
    };
    let archived: bool = row.try_get("archived")?;
    let dissolved: bool = row.try_get("dissolved")?;
    if archived || dissolved {
        return Ok(None);
    }
    let conv_org_id: Option<Uuid> = row.try_get("org_id")?;

    let (media_lower, media_title) = match input.media_kind {
        "audio" => ("audio", "Audio"),
        "video" => ("video", "Video"),
        other => {
            return Err(MessageError::Internal(format!(
                "unsupported call media kind: {other}"
            )));
        }
    };

    let (body, info) = match input.outcome {
        CallOutcome::Missed | CallOutcome::Declined => {
            let (word, system_type) = if input.outcome == CallOutcome::Declined {
                ("Declined", SystemMessageType::CallDeclined)
            } else {
                ("Missed", SystemMessageType::CallMissed)
            };
            let actor_name = display_name(conn, input.initiator_id).await?;
            let body = format!("{word} {media_lower} call from {actor_name}.");
            let info = SystemInfo {
                r#type: system_type,
                actor_id: input.initiator_id,
                user_ids: Vec::new(),
                media_kind: Some(media_lower.to_owned()),
                duration_seconds: None,
            };
            (body, info)
        }
        CallOutcome::Ended { duration_seconds } => {
            let clamped = duration_seconds.max(0);
            let body = format!(
                "{media_title} call ended ({}).",
                format_call_duration(clamped)
            );
            let info = SystemInfo {
                r#type: SystemMessageType::CallEnded,
                actor_id: input.initiator_id,
                user_ids: Vec::new(),
                media_kind: Some(media_lower.to_owned()),
                duration_seconds: Some(clamped),
            };
            (body, info)
        }
    };

    let message = write_system_message_in_tx(
        conn,
        conv_org_id,
        input.conversation_id,
        input.initiator_org_id,
        input.initiator_id,
        &body,
        info,
        false,
    )
    .await?;
    Ok(Some(message))
}

/// Rewrites the `calls.call` card `message_id` to its ended view: locks only that `messages` row,
/// sets status `ended`, title and body "Call ended", no actions, bumps `rev` and writes
/// `message.updated`. Works on archived conversations. Returns `false`, writing nothing, when the
/// message is gone, deleted, already ended, its conversation is dissolved, or its stored payload
/// cannot be read.
pub async fn mark_call_card_ended(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<bool, MessageError> {
    let row = sqlx::query(
        "SELECT m.conversation_id, m.kind, m.payload, c.org_id, \
                c.dissolved_at IS NOT NULL AS dissolved \
         FROM messages m \
         JOIN conversations c ON c.id = m.conversation_id \
         WHERE m.id = $1 \
         FOR UPDATE OF m",
    )
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(false);
    };
    let dissolved: bool = row.try_get("dissolved")?;
    if dissolved {
        return Ok(false);
    }
    let kind: String = row.try_get("kind")?;
    if kind != "card" {
        return Ok(false);
    }

    let conversation_id: Uuid = row.try_get("conversation_id")?;
    let conv_org_id: Option<Uuid> = row.try_get("org_id")?;
    let payload: Option<Value> = row.try_get("payload")?;
    let (card_type, state, mut view) = match stored_card(payload) {
        Ok(card) => card,
        Err(err) => {
            // A stored card we cannot read will not fix itself; do not retry the job.
            tracing::warn!(
                message_id = %message_id,
                error = %err,
                "call card payload unreadable; leaving the card unchanged"
            );
            return Ok(false);
        }
    };
    if card_type != CALL_CARD_TYPE {
        return Ok(false);
    }
    if view.status.as_deref() == Some("ended") {
        return Ok(false);
    }

    view.status = Some("ended".to_owned());
    view.title = CALL_ENDED_TEXT.to_owned();
    view.actions.clear();

    let updated_payload = check_card_limits(&card_type, &state, &view)?;
    check_payload_database_limit(&mut *conn, &updated_payload).await?;

    sqlx::query(
        "UPDATE messages \
         SET payload = $2, body = $3, rev = rev + 1, updated_at = clock_timestamp() \
         WHERE id = $1",
    )
    .bind(message_id)
    .bind(updated_payload)
    .bind(CALL_ENDED_TEXT)
    .execute(&mut *conn)
    .await?;

    let raw = fetch_message_by_id(&mut *conn, conversation_id, message_id, 0)
        .await?
        .ok_or_else(|| MessageError::Internal("updated call card missing".to_owned()))?;
    let message = hydrate_one_message(conn, raw, 0).await?;
    insert_message_updated_event(&mut *conn, conv_org_id, conversation_id, &message, false).await?;
    Ok(true)
}

fn format_call_duration(seconds: i64) -> String {
    let total = seconds.max(0);
    let hours = total / 3600;
    let minutes = (total % 3600) / 60;
    let secs = total % 60;
    if hours > 0 {
        format!("{hours}:{minutes:02}:{secs:02}")
    } else {
        format!("{minutes}:{secs:02}")
    }
}

#[cfg(test)]
mod tests {
    use super::format_call_duration;

    #[test]
    fn duration_formats_minutes_and_hours() {
        assert_eq!(format_call_duration(0), "0:00");
        assert_eq!(format_call_duration(7), "0:07");
        assert_eq!(format_call_duration(65), "1:05");
        assert_eq!(format_call_duration(3599), "59:59");
        assert_eq!(format_call_duration(3600), "1:00:00");
        assert_eq!(format_call_duration(3909), "1:05:09");
    }
}
