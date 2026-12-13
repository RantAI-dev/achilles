//! Domain types and queries for meeting chat messages.

use serde::Serialize;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::types::uuid_string;

/// One chat message inside a numbered meeting session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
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

    row.map(|r| {
        Ok(MeetingMessage {
            id: r.try_get("id")?,
            meeting_id: r.try_get("meeting_id")?,
            session_number: r.try_get("session_number")?,
            seq: r.try_get("seq")?,
            sender_id: r.try_get("sender_id")?,
            body: r.try_get("body")?,
            created_at: r.try_get("created_at")?,
        })
    })
    .transpose()
}
