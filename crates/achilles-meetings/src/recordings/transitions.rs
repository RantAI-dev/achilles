//! Single writer for `meeting_recordings.status` and lifecycle transitions. The transitions that
//! only a `rust` recording takes are in the `composing` module.

mod composing;

use std::time::Duration;

use achilles_core::time::format_epoch_ms;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::events::{emit_recording_changed, emit_recording_ready};
use super::types::{
    MeetingRecording, RECORDING_CONTENT_TYPE, RecorderBackend, RecordingEndReason, RecordingStatus,
    recording_storage_key,
};
use crate::error::MeetingError;

pub use composing::StartBackend;
pub(crate) use composing::write_purge_row;
pub(crate) use composing::{
    RunEnd, close_capture, close_overdue_compose, compose_again_delay, composing_to_failed,
    composing_to_processing, end_capture, processing_to_composing, raise_missing_marks,
    requeue_compose, to_composing,
};

/// Every lifecycle column of a `meeting_recordings` row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordingRow {
    pub id: Uuid,
    pub org_id: Uuid,
    pub meeting_id: Uuid,
    pub session_number: i32,
    pub status: RecordingStatus,
    /// Which recorder makes this recording. A `rust` row has no `egress_id` and no Egress job.
    pub recorder_backend: RecorderBackend,
    /// Whether the recorder had to leave people, or their pictures, out of the file.
    pub missing_people: bool,
    pub missing_pictures: bool,
    pub livekit_room_name: String,
    pub storage_key: String,
    pub egress_id: Option<String>,
    pub started_by: Option<Uuid>,
    pub started_at_ms: i64,
    pub stop_requested_at_ms: Option<i64>,
    /// When the one start retry was issued; `None` while the first start is the only one.
    pub start_retry_started_at_ms: Option<i64>,
    /// The egress id of the first job once it failed before the recording became active. A start
    /// answer or a job for that id must not make the recording active.
    pub start_failed_egress_id: Option<String>,
    pub recorder_left_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    pub end_reason: Option<RecordingEndReason>,
    pub duration_seconds: Option<i32>,
    pub size_bytes: Option<i64>,
    pub blob_id: Option<Uuid>,
    pub processing_attempts: i32,
    pub processing_lease_until_ms: Option<i64>,
    pub processing_next_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

impl RecordingRow {
    /// Whether the first start has failed or its retry is claimed. A start answer for the first job
    /// must not activate the recording from then on.
    #[must_use]
    pub fn first_start_superseded(&self) -> bool {
        self.start_failed_egress_id.is_some() || self.start_retry_started_at_ms.is_some()
    }

    /// Converts this row to the frozen API/event `MeetingRecording` shape.
    #[must_use]
    pub fn to_meeting_recording(&self) -> MeetingRecording {
        MeetingRecording {
            id: self.id,
            meeting_id: self.meeting_id,
            session_number: self.session_number,
            status: self.status,
            started_by: self.started_by,
            started_at: format_epoch_ms(self.started_at_ms),
            ended_at: self.ended_at_ms.map(format_epoch_ms),
            end_reason: self.end_reason,
            duration_seconds: self.duration_seconds,
            size_bytes: self.size_bytes,
            content_type: RECORDING_CONTENT_TYPE.to_owned(),
            is_deletable: self.status.is_deletable(),
            // Only the list reads the compose job. A row that a start or a stop answers with has
            // no compose job that failed.
            is_delayed: false,
            expected_ready_at: None,
            has_missing_people: self.missing_people,
            has_missing_pictures: self.missing_pictures,
            created_at: format_epoch_ms(self.created_at_ms),
            updated_at: format_epoch_ms(self.updated_at_ms),
        }
    }
}

/// A locked recording row together with the locked meeting facts needed to decide a transition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LockedRecording {
    pub row: RecordingRow,
    pub meeting_is_live_in_room: bool,
    pub host_org_id: Uuid,
    pub now_ms: i64,
}

/// Input to insert a new recording row in `starting` status.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewRecording {
    pub id: Uuid,
    pub org_id: Uuid,
    pub meeting_id: Uuid,
    pub session_number: i32,
    pub livekit_room_name: String,
    pub started_by: Option<Uuid>,
}

/// Attempt number and exact lease timestamp (`processing_lease_until` in microseconds since the
/// Unix epoch) returned by [`claim_processing_attempt`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ClaimedAttempt {
    pub attempt: i32,
    pub lease_until_us: i64,
}

/// Input to move a recording into `processing` once a finished MP4 file is observed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProcessingInput {
    pub size_bytes: i64,
    pub duration_seconds: Option<i64>,
    pub reason_if_unset: RecordingEndReason,
}

/// How [`to_failed`] resolves `end_reason` when an earlier reason is already recorded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReasonRule {
    KeepFirst,
    Override,
}

const RECORDING_ROW_COLS: &str = "\
    id, org_id, meeting_id, session_number, status, recorder_backend, missing_people, \
    missing_pictures, livekit_room_name, \
    storage_key, egress_id, started_by, \
    trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms, \
    trunc(extract(epoch FROM stop_requested_at) * 1000)::bigint AS stop_requested_at_ms, \
    trunc(extract(epoch FROM start_retry_started_at) * 1000)::bigint AS start_retry_started_at_ms, \
    start_failed_egress_id, \
    trunc(extract(epoch FROM recorder_left_at) * 1000)::bigint AS recorder_left_at_ms, \
    trunc(extract(epoch FROM ended_at) * 1000)::bigint AS ended_at_ms, \
    end_reason, duration_seconds, size_bytes, blob_id, processing_attempts, \
    trunc(extract(epoch FROM processing_lease_until) * 1000)::bigint AS processing_lease_until_ms, \
    trunc(extract(epoch FROM processing_next_at) * 1000)::bigint AS processing_next_at_ms, \
    trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
    trunc(extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms";

fn parse_recording_row(row: &PgRow) -> Result<RecordingRow, MeetingError> {
    let status_str: String = row.try_get("status")?;
    let backend_str: String = row.try_get("recorder_backend")?;
    let end_reason_str: Option<String> = row.try_get("end_reason")?;

    let status = RecordingStatus::parse(&status_str).ok_or_else(|| MeetingError::Internal {
        cause: format!("unknown recording status: {status_str}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let recorder_backend =
        RecorderBackend::parse(&backend_str).ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown recorder backend: {backend_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
    let end_reason = end_reason_str
        .map(|s| {
            RecordingEndReason::parse(&s).ok_or_else(|| MeetingError::Internal {
                cause: format!("unknown recording end_reason: {s}"),
                retry: achilles_core::error::RetryClass::Refused,
            })
        })
        .transpose()?;

    Ok(RecordingRow {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        meeting_id: row.try_get("meeting_id")?,
        session_number: row.try_get("session_number")?,
        status,
        recorder_backend,
        missing_people: row.try_get("missing_people")?,
        missing_pictures: row.try_get("missing_pictures")?,
        livekit_room_name: row.try_get("livekit_room_name")?,
        storage_key: row.try_get("storage_key")?,
        egress_id: row.try_get("egress_id")?,
        started_by: row.try_get("started_by")?,
        started_at_ms: row.try_get("started_at_ms")?,
        stop_requested_at_ms: row.try_get("stop_requested_at_ms")?,
        start_retry_started_at_ms: row.try_get("start_retry_started_at_ms")?,
        start_failed_egress_id: row.try_get("start_failed_egress_id")?,
        recorder_left_at_ms: row.try_get("recorder_left_at_ms")?,
        ended_at_ms: row.try_get("ended_at_ms")?,
        end_reason,
        duration_seconds: row.try_get("duration_seconds")?,
        size_bytes: row.try_get("size_bytes")?,
        blob_id: row.try_get("blob_id")?,
        processing_attempts: row.try_get("processing_attempts")?,
        processing_lease_until_ms: row.try_get("processing_lease_until_ms")?,
        processing_next_at_ms: row.try_get("processing_next_at_ms")?,
        created_at_ms: row.try_get("created_at_ms")?,
        updated_at_ms: row.try_get("updated_at_ms")?,
    })
}

/// Precondition: takes no locks; resolves `(org_id, meeting_id)` before a caller acquires row locks.
pub(crate) async fn resolve_recording(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<Option<(Uuid, Uuid)>, MeetingError> {
    let row: Option<(Uuid, Uuid)> =
        sqlx::query_as("SELECT org_id, meeting_id FROM meeting_recordings WHERE id = $1")
            .bind(recording_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(row)
}

/// Precondition: caller holds no locks yet; locks `organizations` FOR KEY SHARE, `meetings` FOR UPDATE, and `meeting_recordings` FOR UPDATE.
pub(crate) async fn lock_recording(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<Option<LockedRecording>, MeetingError> {
    let Some((org_id, meeting_id)) = resolve_recording(conn, recording_id).await? else {
        return Ok(None);
    };

    let org_exists: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
            .bind(org_id)
            .fetch_optional(&mut *conn)
            .await?;
    if org_exists.is_none() {
        return Ok(None);
    }

    let meeting_row = sqlx::query(
        "SELECT host_org_id, status, livekit_room_name \
         FROM meetings \
         WHERE id = $1 AND org_id = $2 \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .bind(org_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(meeting_row) = meeting_row else {
        return Ok(None);
    };
    let host_org_id: Uuid = meeting_row.try_get("host_org_id")?;
    let meeting_status: String = meeting_row.try_get("status")?;
    let meeting_room_name: String = meeting_row.try_get("livekit_room_name")?;

    let rec_sql = format!(
        "SELECT {RECORDING_ROW_COLS}, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM meeting_recordings \
         WHERE id = $1 AND org_id = $2 AND meeting_id = $3 \
         FOR UPDATE"
    );
    let rec_row = sqlx::query(sqlx::AssertSqlSafe(rec_sql))
        .bind(recording_id)
        .bind(org_id)
        .bind(meeting_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(rec_row) = rec_row else {
        return Ok(None);
    };

    let now_ms: i64 = rec_row.try_get("now_ms")?;
    let row = parse_recording_row(&rec_row)?;
    let meeting_is_live_in_room =
        meeting_status == "live" && meeting_room_name == row.livekit_room_name;

    Ok(Some(LockedRecording {
        row,
        meeting_is_live_in_room,
        host_org_id,
        now_ms,
    }))
}

/// Precondition: caller holds the `organizations` and `meetings` locks for `(org_id, meeting_id)`.
pub(crate) async fn lock_recording_for_meeting(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
    recording_id: Uuid,
) -> Result<Option<RecordingRow>, MeetingError> {
    let sql = format!(
        "SELECT {RECORDING_ROW_COLS} \
         FROM meeting_recordings \
         WHERE id = $1 AND org_id = $2 AND meeting_id = $3 \
         FOR UPDATE"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(recording_id)
        .bind(org_id)
        .bind(meeting_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref().map(parse_recording_row).transpose()
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE` (or only reads inside its tx).
pub(crate) async fn fetch_recording_row(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<Option<RecordingRow>, MeetingError> {
    let sql = format!(
        "SELECT {RECORDING_ROW_COLS} \
         FROM meeting_recordings \
         WHERE id = $1"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(recording_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref().map(parse_recording_row).transpose()
}

/// Precondition: caller holds `organizations` FOR KEY SHARE and the `meetings` row `FOR UPDATE`.
pub(crate) async fn lock_active_recording_of_meeting(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<Option<RecordingRow>, MeetingError> {
    let sql = format!(
        "SELECT {RECORDING_ROW_COLS} \
         FROM meeting_recordings \
         WHERE meeting_id = $1 \
           AND status IN ('starting', 'recording', 'stopping') \
         FOR UPDATE"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(meeting_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref().map(parse_recording_row).transpose()
}

/// Precondition: caller holds `organizations` FOR KEY SHARE and the `meetings` row `FOR UPDATE`.
/// A `rust` start writes the key row and the queued capture job in the same transaction, so a
/// recorder finds its work as soon as the row can be seen.
pub(crate) async fn insert_starting(
    conn: &mut PgConnection,
    new: &NewRecording,
    backend: StartBackend<'_>,
) -> Result<bool, MeetingError> {
    composing::check_start_backend(backend)?;
    let storage_key = recording_storage_key(new.org_id, new.id);
    let res = sqlx::query(
        "INSERT INTO meeting_recordings ( \
             id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, \
             started_by, recorder_backend \
         ) \
         VALUES ($1, $2, $3, $4, 'starting', $5, $6, $7, $8) \
         ON CONFLICT ((1)) WHERE status IN ('starting', 'recording', 'stopping') DO NOTHING",
    )
    .bind(new.id)
    .bind(new.org_id)
    .bind(new.meeting_id)
    .bind(new.session_number)
    .bind(&new.livekit_room_name)
    .bind(&storage_key)
    .bind(new.started_by)
    .bind(backend.recorder().as_str())
    .execute(&mut *conn)
    .await?;

    if res.rows_affected() == 0 {
        return Ok(false);
    }

    composing::insert_start_rows(conn, new, backend).await?;
    emit_recording_changed(conn, new.id).await?;
    Ok(true)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn bind_egress_id(
    conn: &mut PgConnection,
    recording_id: Uuid,
    egress_id: &str,
) -> Result<bool, MeetingError> {
    if egress_id.is_empty() || egress_id.chars().count() > 128 {
        return Ok(false);
    }
    // Use a SQL savepoint so a unique_violation on `uq_meeting_recordings_egress_id` does not
    // abort the surrounding transaction (e.g. a webhook dedupe insert).
    sqlx::query("SAVEPOINT sp_bind_egress_id")
        .execute(&mut *conn)
        .await?;
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET egress_id = $2, updated_at = now() \
         WHERE id = $1 AND egress_id IS NULL",
    )
    .bind(recording_id)
    .bind(egress_id)
    .execute(&mut *conn)
    .await;
    match res {
        Ok(done) => {
            sqlx::query("RELEASE SAVEPOINT sp_bind_egress_id")
                .execute(&mut *conn)
                .await?;
            Ok(done.rows_affected() > 0)
        }
        Err(sqlx::Error::Database(db_err)) if db_err.code().as_deref() == Some("23505") => {
            tracing::warn!(
                recording_id = %recording_id,
                egress_id = %egress_id,
                "ignoring duplicate egress_id already bound to another recording"
            );
            sqlx::query("ROLLBACK TO SAVEPOINT sp_bind_egress_id")
                .execute(&mut *conn)
                .await?;
            sqlx::query("RELEASE SAVEPOINT sp_bind_egress_id")
                .execute(&mut *conn)
                .await?;
            Ok(false)
        }
        Err(err) => {
            let _ = sqlx::query("ROLLBACK TO SAVEPOINT sp_bind_egress_id")
                .execute(&mut *conn)
                .await;
            let _ = sqlx::query("RELEASE SAVEPOINT sp_bind_egress_id")
                .execute(&mut *conn)
                .await;
            Err(err.into())
        }
    }
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn set_recorder_left(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET recorder_left_at = now(), updated_at = now() \
         WHERE id = $1 \
           AND recorder_left_at IS NULL \
           AND status IN ('starting', 'recording', 'stopping')",
    )
    .bind(recording_id)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn clear_recorder_left(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET recorder_left_at = NULL, updated_at = now() \
         WHERE id = $1 AND recorder_left_at IS NOT NULL",
    )
    .bind(recording_id)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Claims the one start retry: stamps `start_retry_started_at` while `egress_id` still names the
/// failed job. Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn claim_start_retry(
    conn: &mut PgConnection,
    recording_id: Uuid,
    failed_egress_id: &str,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET start_retry_started_at = now(), \
             start_failed_egress_id = COALESCE(start_failed_egress_id, $2), \
             updated_at = now() \
         WHERE id = $1 \
           AND status = 'starting' \
           AND start_retry_started_at IS NULL \
           AND egress_id = $2",
    )
    .bind(recording_id)
    .bind(failed_egress_id)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Records that the row's bound job failed before it became active. Precondition: caller holds the
/// `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn mark_start_failed(
    conn: &mut PgConnection,
    recording_id: Uuid,
    failed_egress_id: &str,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET start_failed_egress_id = $2, updated_at = now() \
         WHERE id = $1 \
           AND status = 'starting' \
           AND egress_id = $2 \
           AND start_failed_egress_id IS NULL",
    )
    .bind(recording_id)
    .bind(failed_egress_id)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Binds the retry's egress id in place of the failed one. Precondition: caller holds the
/// `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn replace_retry_egress_id(
    conn: &mut PgConnection,
    recording_id: Uuid,
    failed_egress_id: &str,
    retry_egress_id: &str,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET egress_id = $3, updated_at = now() \
         WHERE id = $1 \
           AND status = 'starting' \
           AND start_retry_started_at IS NOT NULL \
           AND egress_id = $2",
    )
    .bind(recording_id)
    .bind(failed_egress_id)
    .bind(retry_egress_id)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn to_recording(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET status = 'recording', updated_at = now() \
         WHERE id = $1 AND status = 'starting'",
    )
    .bind(recording_id)
    .execute(&mut *conn)
    .await?;

    if res.rows_affected() == 0 {
        return Ok(false);
    }

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`.
pub(crate) async fn to_stopping(
    conn: &mut PgConnection,
    recording_id: Uuid,
    reason: RecordingEndReason,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET status = 'stopping', \
             end_reason = COALESCE(end_reason, $2), \
             stop_requested_at = COALESCE(stop_requested_at, now()), \
             updated_at = now() \
         WHERE id = $1 AND status IN ('starting', 'recording')",
    )
    .bind(recording_id)
    .bind(reason.as_str())
    .execute(&mut *conn)
    .await?;

    if res.rows_affected() == 0 {
        return Ok(false);
    }

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`. Only an `egress` row takes
/// a finished file this way. The file of a `rust` row comes from `composing_to_processing`.
pub(crate) async fn to_processing(
    conn: &mut PgConnection,
    recording_id: Uuid,
    input: ProcessingInput,
) -> Result<bool, MeetingError> {
    if input.size_bytes <= 0 {
        return Err(MeetingError::Internal {
            cause: "recording size_bytes must be positive".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        });
    }
    let duration_seconds: Option<i32> = input
        .duration_seconds
        .map(|d| i32::try_from(d.max(0)).unwrap_or(i32::MAX));

    // Active rows keep any earlier reason or fall back to `reason_if_unset`. A failed row may
    // recover only when `blob_id IS NULL` and `end_reason <> 'processing_failed'`, rewriting
    // `egress_lost` to `egress_interrupted`, and only within 23 hours of its end: after 24 hours
    // the daily clean-up may be deleting its file, and the spare hour keeps the two apart.
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET status = 'processing', \
             ended_at = COALESCE(ended_at, now()), \
             end_reason = CASE \
                 WHEN status = 'failed' AND end_reason = 'egress_lost' THEN 'egress_interrupted' \
                 ELSE COALESCE(end_reason, $4) \
             END, \
             size_bytes = $2, \
             duration_seconds = COALESCE( \
                 $3, \
                 duration_seconds, \
                 GREATEST(0, trunc(extract(epoch FROM (COALESCE(ended_at, now()) - started_at)))::integer) \
             ), \
             processing_attempts = 0, \
             processing_lease_until = NULL, \
             processing_next_at = now(), \
             updated_at = now() \
         WHERE id = $1 \
           AND recorder_backend = 'egress' \
           AND ( \
               status IN ('starting', 'recording', 'stopping') \
               OR (status = 'failed' AND blob_id IS NULL AND end_reason IS DISTINCT FROM 'processing_failed' \
                   AND ended_at > now() - interval '23 hours') \
           )",
    )
    .bind(recording_id)
    .bind(input.size_bytes)
    .bind(duration_seconds)
    .bind(input.reason_if_unset.as_str())
    .execute(&mut *conn)
    .await?;

    if res.rows_affected() == 0 {
        return Ok(false);
    }

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`. An active `rust` row that
/// has a log object is refused: its capture ends through `end_capture`, which puts the captured
/// part together. A `rust` row that fails loses its key and its log in the same transaction.
pub(crate) async fn to_failed(
    conn: &mut PgConnection,
    recording_id: Uuid,
    reason: RecordingEndReason,
    rule: ReasonRule,
) -> Result<bool, MeetingError> {
    to_failed_inner(conn, recording_id, reason, rule, None).await
}

async fn to_failed_inner(
    conn: &mut PgConnection,
    recording_id: Uuid,
    reason: RecordingEndReason,
    rule: ReasonRule,
    claim_fence: Option<(i32, i64)>,
) -> Result<bool, MeetingError> {
    let allow_override = matches!(rule, ReasonRule::Override);
    let claimed_attempt = claim_fence.map(|(attempt, _)| attempt);
    let claimed_lease_until_us = claim_fence.map(|(_, lease_us)| lease_us);
    let failed: Option<(Uuid, String)> = sqlx::query_as(
        "UPDATE meeting_recordings \
         SET status = 'failed', \
             ended_at = COALESCE(ended_at, now()), \
             end_reason = CASE \
                 WHEN $3 THEN \
                     CASE \
                         WHEN $2 = 'egress_lost' AND end_reason = 'start_timeout' THEN 'start_timeout' \
                         ELSE $2 \
                     END \
                 ELSE COALESCE(end_reason, $2) \
             END, \
             processing_lease_until = NULL, \
             processing_next_at = NULL, \
             updated_at = now() \
         WHERE id = $1 \
           AND status IN ('starting', 'recording', 'stopping', 'processing') \
           AND ( \
               $4::integer IS NULL \
               OR ( \
                   status = 'processing' \
                   AND processing_attempts = $4 \
                   AND (extract(epoch FROM processing_lease_until) * 1000000)::bigint = $5 \
               ) \
           ) \
           AND ( \
               recorder_backend = 'egress' \
               OR status = 'processing' \
               OR NOT EXISTS ( \
                   SELECT 1 FROM meeting_recording_log_objects o WHERE o.recording_id = $1 \
               ) \
           ) \
         RETURNING org_id, recorder_backend",
    )
    .bind(recording_id)
    .bind(reason.as_str())
    .bind(allow_override)
    .bind(claimed_attempt)
    .bind(claimed_lease_until_us)
    .fetch_optional(&mut *conn)
    .await?;

    let Some((org_id, backend)) = failed else {
        return Ok(false);
    };
    if backend == RecorderBackend::Rust.as_str() {
        composing::settle_ended_recording(conn, recording_id, org_id, None).await?;
    }

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE` and inserted `blob_id` in this transaction.
pub(crate) async fn to_ready(
    conn: &mut PgConnection,
    recording_id: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    claimed_attempt: i32,
) -> Result<bool, MeetingError> {
    to_ready_inner(
        conn,
        recording_id,
        blob_id,
        size_bytes,
        claimed_attempt,
        None,
    )
    .await
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE` and inserted `blob_id` in
/// this transaction; fences on `status`, `processing_attempts`, and `processing_lease_until`.
pub(crate) async fn to_ready_claimed(
    conn: &mut PgConnection,
    recording_id: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    claimed_attempt: i32,
    claimed_lease_until_us: i64,
) -> Result<bool, MeetingError> {
    to_ready_inner(
        conn,
        recording_id,
        blob_id,
        size_bytes,
        claimed_attempt,
        Some(claimed_lease_until_us),
    )
    .await
}

async fn to_ready_inner(
    conn: &mut PgConnection,
    recording_id: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    claimed_attempt: i32,
    claimed_lease_until_us: Option<i64>,
) -> Result<bool, MeetingError> {
    if size_bytes <= 0 {
        return Err(MeetingError::Internal {
            cause: "recording size_bytes must be positive".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        });
    }
    let updated: Option<(Uuid, Uuid, String)> = sqlx::query_as(
        "UPDATE meeting_recordings \
         SET status = 'ready', \
             blob_id = $2, \
             size_bytes = $3, \
             processing_lease_until = NULL, \
             processing_next_at = NULL, \
             updated_at = now() \
         WHERE id = $1 \
           AND status = 'processing' \
           AND processing_attempts = $4 \
           AND ( \
               ($5::bigint IS NULL AND processing_lease_until IS NULL) \
               OR ( \
                   $5::bigint IS NOT NULL \
                   AND (extract(epoch FROM processing_lease_until) * 1000000)::bigint = $5 \
               ) \
           ) \
         RETURNING org_id, meeting_id, recorder_backend",
    )
    .bind(recording_id)
    .bind(blob_id)
    .bind(size_bytes)
    .bind(claimed_attempt)
    .bind(claimed_lease_until_us)
    .fetch_optional(&mut *conn)
    .await?;

    let Some((org_id, meeting_id, backend)) = updated else {
        return Ok(false);
    };
    // The file is ready, so the log it was made from is no longer needed.
    if backend == RecorderBackend::Rust.as_str() {
        composing::settle_ended_recording(conn, recording_id, org_id, None).await?;
    }

    emit_recording_changed(conn, recording_id).await?;
    emit_recording_ready(conn, org_id, meeting_id, recording_id).await?;
    Ok(true)
}

/// Precondition: caller holds the `meetings` row `FOR UPDATE`.
pub(crate) async fn stop_active_recording_in_tx(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<bool, MeetingError> {
    let Some(row) = lock_active_recording_of_meeting(conn, meeting_id).await? else {
        return Ok(false);
    };
    to_stopping(conn, row.id, RecordingEndReason::MeetingEnded).await
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`.
/// Verifies `status = 'processing'`, `processing_attempts = claimed_attempt`, and that
/// `processing_lease_until` matches `claimed_lease_until_us` to the microsecond.
pub(crate) async fn owns_claimed_attempt(
    conn: &mut PgConnection,
    row: &RecordingRow,
    claimed_attempt: i32,
    claimed_lease_until_us: i64,
) -> Result<bool, MeetingError> {
    if row.status != RecordingStatus::Processing || row.processing_attempts != claimed_attempt {
        return Ok(false);
    }
    let matches_lease: bool = sqlx::query_scalar(
        "SELECT COALESCE( \
             (extract(epoch FROM processing_lease_until) * 1000000)::bigint = $2, \
             false \
         ) \
         FROM meeting_recordings \
         WHERE id = $1",
    )
    .bind(row.id)
    .bind(claimed_lease_until_us)
    .fetch_one(&mut *conn)
    .await?;
    Ok(matches_lease)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE` and the hash advisory lock.
/// Does not write `status`.
pub(crate) async fn claim_processing_attempt(
    conn: &mut PgConnection,
    recording_id: Uuid,
    expected_attempt: i32,
    lease_duration: Duration,
) -> Result<Option<ClaimedAttempt>, MeetingError> {
    let lease_ms = i64::try_from(lease_duration.as_millis()).unwrap_or(i64::MAX);
    let claimed: Option<(i32, i64)> = sqlx::query_as(
        "UPDATE meeting_recordings \
         SET processing_attempts = processing_attempts + 1, \
             processing_lease_until = now() + ($3 * interval '1 millisecond'), \
             updated_at = now() \
         WHERE id = $1 \
           AND status = 'processing' \
           AND processing_attempts = $2 \
           AND processing_next_at <= now() \
           AND (processing_lease_until IS NULL OR processing_lease_until <= now()) \
         RETURNING \
             processing_attempts, \
             (extract(epoch FROM processing_lease_until) * 1000000)::bigint",
    )
    .bind(recording_id)
    .bind(expected_attempt)
    .bind(lease_ms)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(claimed.map(|(attempt, lease_until_us)| ClaimedAttempt {
        attempt,
        lease_until_us,
    }))
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`. Does not write `status`.
pub(crate) async fn schedule_processing_retry(
    conn: &mut PgConnection,
    recording_id: Uuid,
    claimed_attempt: i32,
    claimed_lease_until_us: i64,
    retry_delay: Duration,
) -> Result<bool, MeetingError> {
    let delay_ms = i64::try_from(retry_delay.as_millis()).unwrap_or(i64::MAX);
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET processing_lease_until = NULL, \
             processing_next_at = now() + ($3 * interval '1 millisecond'), \
             updated_at = now() \
         WHERE id = $1 \
           AND status = 'processing' \
           AND processing_attempts = $2 \
           AND (extract(epoch FROM processing_lease_until) * 1000000)::bigint = $4",
    )
    .bind(recording_id)
    .bind(claimed_attempt)
    .bind(delay_ms)
    .bind(claimed_lease_until_us)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`. Gives back a claimed
/// attempt on worker shutdown without writing `status`.
pub(crate) async fn give_back_processing_attempt(
    conn: &mut PgConnection,
    recording_id: Uuid,
    claimed_attempt: i32,
    claimed_lease_until_us: i64,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET processing_attempts = processing_attempts - 1, \
             processing_lease_until = NULL, \
             processing_next_at = now(), \
             updated_at = now() \
         WHERE id = $1 \
           AND status = 'processing' \
           AND processing_attempts = $2 \
           AND processing_attempts > 0 \
           AND (extract(epoch FROM processing_lease_until) * 1000000)::bigint = $3",
    )
    .bind(recording_id)
    .bind(claimed_attempt)
    .bind(claimed_lease_until_us)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Precondition: caller holds the `meeting_recordings` row `FOR UPDATE`. Fences the final
/// failure to `status = 'processing'`, `processing_attempts = claimed_attempt`, and
/// `processing_lease_until = claimed_lease_until_us`, then delegates the status write.
pub(crate) async fn fail_claimed_processing(
    conn: &mut PgConnection,
    recording_id: Uuid,
    claimed_attempt: i32,
    claimed_lease_until_us: i64,
) -> Result<bool, MeetingError> {
    to_failed_inner(
        conn,
        recording_id,
        RecordingEndReason::ProcessingFailed,
        ReasonRule::Override,
        Some((claimed_attempt, claimed_lease_until_us)),
    )
    .await
}
