//! Chat writes the calls module makes (W3-7, docs/calendar-meetings.md "Calls"): the `call_missed` /
//! `call_ended` system message and the "Call ended" rewrite of a large-group call card. Both take a
//! bare connection, because the calls job handlers only get one, and neither touches the roster.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MessageError;
use crate::types::Message;

/// A call's end, as the system message reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CallSystemMessage {
    pub conversation_id: Uuid,
    pub initiator_org_id: Uuid,
    pub initiator_id: Uuid,
    /// `"audio"` or `"video"`.
    pub media_kind: &'static str,
    /// `None` writes `call_missed` (the call was never answered); `Some` writes `call_ended`.
    pub duration_seconds: Option<i64>,
}

/// Writes one `call_missed` or `call_ended` system message on `conn`, which the caller's
/// transaction owns: locks and bumps the counter, inserts the row, moves
/// `conversations.last_message_at` and writes `message.created`. Never touches
/// `conversation_members`. Returns `None`, writing nothing, when the conversation is archived or
/// dissolved.
pub async fn insert_call_system_message(
    _conn: &mut PgConnection,
    _input: CallSystemMessage,
) -> Result<Option<Message>, MessageError> {
    Err(MessageError::Internal(
        "call system messages are not implemented yet".to_owned(),
    ))
}

/// Rewrites the `calls.call` card `message_id` to its ended view: locks only that `messages` row,
/// sets status `ended`, title and body "Call ended", no actions, bumps `rev` and writes
/// `message.updated`. Works on archived conversations. Returns `false`, writing nothing, when the
/// message is gone, deleted, already ended or its conversation is dissolved.
pub async fn mark_call_card_ended(
    _conn: &mut PgConnection,
    _message_id: Uuid,
) -> Result<bool, MessageError> {
    Err(MessageError::Internal(
        "call cards are not implemented yet".to_owned(),
    ))
}
