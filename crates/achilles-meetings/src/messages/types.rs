//! Domain types and queries for meeting chat messages.

use std::fmt;

use serde::Serialize;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::types::uuid_string;

/// One chat message inside a numbered meeting session.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingMessage {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    #[serde(serialize_with = "uuid_string")]
    pub meeting_id: Uuid,
    pub session_number: i32,
    pub seq: i64,
    #[serde(serialize_with = "uuid_string")]
    pub sender_id: Uuid,
    pub body: String,
    pub created_at: String,
}

impl fmt::Debug for MeetingMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MeetingMessage")
            .field("id", &self.id)
            .field("meeting_id", &self.meeting_id)
            .field("session_number", &self.session_number)
            .field("seq", &self.seq)
            .field("sender_id", &self.sender_id)
            .field("body", &"<redacted>")
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// Unvalidated input for sending a message inside a meeting.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct SendMeetingMessageInput {
    pub body: String,
    pub idempotency_key: Option<String>,
}

impl fmt::Debug for SendMeetingMessageInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SendMeetingMessageInput")
            .field("body", &"<redacted>")
            .field("idempotency_key", &self.idempotency_key)
            .finish()
    }
}

pub(crate) fn parse_message_row(row: &PgRow) -> Result<MeetingMessage, sqlx::Error> {
    Ok(MeetingMessage {
        id: row.try_get("id")?,
        meeting_id: row.try_get("meeting_id")?,
        session_number: row.try_get("session_number")?,
        seq: row.try_get("seq")?,
        sender_id: row.try_get("sender_id")?,
        body: row.try_get("body")?,
        created_at: row.try_get("created_at")?,
    })
}

/// Fetches a single meeting message by id, formatting `created_at` as UTC ISO-8601 milliseconds.
pub(crate) async fn fetch_message(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<Option<MeetingMessage>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, meeting_id, session_number, seq, sender_id, body, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
         FROM meeting_messages \
         WHERE id = $1",
    )
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;

    row.as_ref().map(parse_message_row).transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_redacts_message_body() {
        let secret = "top-secret-meeting-text";
        let msg = MeetingMessage {
            id: Uuid::nil(),
            meeting_id: Uuid::nil(),
            session_number: 1,
            seq: 1,
            sender_id: Uuid::nil(),
            body: secret.to_owned(),
            created_at: "2026-12-01T00:00:00.000Z".to_owned(),
        };
        let msg_dbg = format!("{msg:?}");
        assert!(!msg_dbg.contains(secret), "{msg_dbg}");
        assert!(msg_dbg.contains("<redacted>"), "{msg_dbg}");

        let input = SendMeetingMessageInput {
            body: secret.to_owned(),
            idempotency_key: Some("k-1".to_owned()),
        };
        let input_dbg = format!("{input:?}");
        assert!(!input_dbg.contains(secret), "{input_dbg}");
        assert!(input_dbg.contains("<redacted>"), "{input_dbg}");
    }
}
