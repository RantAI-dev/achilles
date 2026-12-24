//! Session-scoped visibility queries for meeting recordings ("who may watch").

use achilles_core::time::format_epoch_ms;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::expected_ready::Queue;
use super::types::{MeetingRecording, RecordingStatus, parse_meeting_recording_row};
use crate::error::MeetingError;
use crate::session_access::can_read_session_predicate;

/// A readable recording row together with storage and keyset cursor metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadableRecording {
    pub recording: MeetingRecording,
    pub blob_id: Option<Uuid>,
    pub cursor_created_at: String,
}

const READABLE_SELECT: &str = "\
    SELECT r.id, r.meeting_id, r.session_number, r.status, r.started_by, \
           to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at, \
           to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
           r.end_reason, r.duration_seconds, r.size_bytes, r.blob_id, \
           (SELECT b.content_type FROM blobs b WHERE b.id = r.blob_id) AS content_type, \
           r.missing_people, r.missing_pictures, \
           to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
           to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
           to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_created_at, \
           (r.status IN ('composing', 'processing') AND EXISTS ( \
               SELECT 1 FROM meeting_recording_jobs j \
               WHERE j.recording_id = r.id AND j.kind = 'compose' AND j.first_failed_at IS NOT NULL \
           )) AS is_delayed";

const READABLE_JOINS: &str = "\
    FROM meeting_recordings r \
    JOIN meetings m ON m.id = r.meeting_id \
    JOIN meeting_participants mp \
      ON mp.meeting_id = m.id \
     AND mp.participant_org_id = $2 \
     AND mp.user_id = $3 \
    JOIN org_members om \
      ON om.org_id = mp.participant_org_id \
     AND om.user_id = mp.user_id \
    JOIN users u ON u.id = om.user_id";

fn parse_readable_recording(row: &PgRow) -> Result<ReadableRecording, MeetingError> {
    Ok(ReadableRecording {
        recording: parse_meeting_recording_row(row)?,
        blob_id: row.try_get("blob_id")?,
        cursor_created_at: row.try_get("cursor_created_at")?,
    })
}

/// Lists recordings of `meeting_id` visible to `(org_id, user_id)`, newest first by `(created_at, id)`.
pub(crate) async fn list_readable_recordings(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    meeting_id: Uuid,
    cursor: Option<(&str, Uuid)>,
    limit: i64,
) -> Result<Vec<ReadableRecording>, MeetingError> {
    if limit <= 0 {
        return Ok(Vec::new());
    }

    let cursor_ca = cursor.map(|(ca, _)| ca);
    let cursor_id = cursor.map(|(_, id)| id);
    let predicate = can_read_session_predicate("r.session_number");
    let sql = format!(
        "{READABLE_SELECT} \
         {READABLE_JOINS} \
         WHERE r.meeting_id = $1 \
           AND r.org_id = $2 \
           AND m.org_id = $2 \
           AND m.kind <> 'call' \
           AND {predicate} \
           AND ($4::text IS NULL OR (r.created_at, r.id) < ($4::timestamptz, $5::uuid)) \
         ORDER BY r.created_at DESC, r.id DESC \
         LIMIT $6"
    );

    let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(meeting_id)
        .bind(org_id)
        .bind(user_id)
        .bind(cursor_ca)
        .bind(cursor_id)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        out.push(parse_readable_recording(row)?);
    }
    fill_expected_ready_at(conn, &mut out).await?;
    Ok(out)
}

/// Puts the expected time on the recordings that are being put together: only a `rust` recording
/// can be `composing`. No other answer carries such a row.
async fn fill_expected_ready_at(
    conn: &mut PgConnection,
    rows: &mut [ReadableRecording],
) -> Result<(), MeetingError> {
    let is_composing = |row: &ReadableRecording| row.recording.status == RecordingStatus::Composing;
    if !rows.iter().any(is_composing) {
        return Ok(());
    }
    let queue = Queue::read(conn).await?;
    for row in rows.iter_mut().filter(|row| is_composing(row)) {
        row.recording.expected_ready_at = queue
            .expected_ready_ms(row.recording.id)
            .map(format_epoch_ms);
    }
    Ok(())
}

/// Finds a single recording of `meeting_id` if `(org_id, user_id)` may read its session.
pub(crate) async fn find_readable_recording(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    meeting_id: Uuid,
    recording_id: Uuid,
) -> Result<Option<ReadableRecording>, MeetingError> {
    let predicate = can_read_session_predicate("r.session_number");
    let sql = format!(
        "{READABLE_SELECT} \
         {READABLE_JOINS} \
         WHERE r.id = $4 \
           AND r.meeting_id = $1 \
           AND r.org_id = $2 \
           AND m.org_id = $2 \
           AND m.kind <> 'call' \
           AND {predicate}"
    );

    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(meeting_id)
        .bind(org_id)
        .bind(user_id)
        .bind(recording_id)
        .fetch_optional(&mut *conn)
        .await?;

    row.as_ref().map(parse_readable_recording).transpose()
}
