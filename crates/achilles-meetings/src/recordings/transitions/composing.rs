//! Transitions that only a `rust` recording takes. Its capture ends in `composing`, a compose run
//! turns its log into the file and hands it to `processing`, and the hash worker may hand a file
//! it rejects back. Also here: the rows a `rust` start writes, and what goes away when such a
//! recording ends.
//!
//! Every function expects the caller to hold the `meeting_recordings` row `FOR UPDATE`. The job
//! row is written after it, then the other tables, which is the lock order of the crate.
//! None of them checks a worker's fence: the caller does that before it calls.

use std::time::Duration;

use achilles_core::error::RetryClass;
use sqlx::PgConnection;
use uuid::Uuid;

use super::{NewRecording, ReasonRule, to_failed};
use crate::error::MeetingError;
use crate::recordings::events::emit_recording_changed;
use crate::recordings::types::{RecorderBackend, RecordingEndReason, is_recording_output_key};

/// What the compose job says after the hash worker rejected its file.
const OUTPUT_REJECTED: &str = "output_rejected";
/// What the compose job says when its deadline ended the recording.
const DEADLINE_PASSED: &str = "deadline_passed";

/// The recorder a new recording starts with, and what a `rust` start stores with the row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartBackend<'a> {
    Egress,
    /// `key_salt` and `master_key_id` (the first 8 hex chars of the master key's SHA-256) become
    /// the key row of the recording's log. The key itself is never stored.
    Rust {
        key_salt: &'a [u8; 32],
        master_key_id: &'a str,
    },
}

impl StartBackend<'_> {
    pub(super) const fn recorder(self) -> RecorderBackend {
        match self {
            Self::Egress => RecorderBackend::Egress,
            Self::Rust { .. } => RecorderBackend::Rust,
        }
    }
}

fn refused(cause: &str) -> MeetingError {
    MeetingError::Internal {
        cause: cause.to_owned(),
        retry: RetryClass::Refused,
    }
}

/// Refuses a `rust` start whose master key id is not 8 lowercase hex chars, before any row is
/// written.
pub(super) fn check_start_backend(backend: StartBackend<'_>) -> Result<(), MeetingError> {
    let StartBackend::Rust { master_key_id, .. } = backend else {
        return Ok(());
    };
    let is_key_id = master_key_id.len() == 8
        && master_key_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if is_key_id {
        Ok(())
    } else {
        Err(refused("recording master key id must be 8 hex chars"))
    }
}

/// Writes the key row and the queued capture job of a `rust` recording that was just inserted.
pub(super) async fn insert_start_rows(
    conn: &mut PgConnection,
    new: &NewRecording,
    backend: StartBackend<'_>,
) -> Result<(), MeetingError> {
    let StartBackend::Rust {
        key_salt,
        master_key_id,
    } = backend
    else {
        return Ok(());
    };
    sqlx::query(
        "INSERT INTO meeting_recording_jobs (recording_id, kind, org_id, status) \
         VALUES ($1, 'capture', $2, 'queued')",
    )
    .bind(new.id)
    .bind(new.org_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO meeting_recording_log_keys (recording_id, org_id, key_salt, master_key_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(new.id)
    .bind(new.org_id)
    .bind(key_salt.as_slice())
    .bind(master_key_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Marks that the recorder had to leave people, or their pictures, out of the file. A mark is
/// only raised, never taken back, and a call that raises none writes nothing. Unlike the other
/// functions here it changes no status: the caller holds the row `FOR NO KEY UPDATE` or stronger.
pub(crate) async fn raise_missing_marks(
    conn: &mut PgConnection,
    recording_id: Uuid,
    people: bool,
    pictures: bool,
) -> Result<bool, MeetingError> {
    if !people && !pictures {
        return Ok(false);
    }
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET missing_people = missing_people OR $2, \
             missing_pictures = missing_pictures OR $3, \
             updated_at = now() \
         WHERE id = $1 \
           AND recorder_backend = 'rust' \
           AND ((NOT missing_people AND $2) OR (NOT missing_pictures AND $3))",
    )
    .bind(recording_id)
    .bind(people)
    .bind(pictures)
    .execute(&mut *conn)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Ends the capture of a `rust` recording that stored at least one log object: the row becomes
/// `composing`, the capture job `done`, and a compose job waits with the deadline after which the
/// log is no longer kept. An earlier end reason stays, and a lost recorder is stored as an
/// interrupted one because the captured part will be there.
pub(crate) async fn to_composing(
    conn: &mut PgConnection,
    recording_id: Uuid,
    reason: RecordingEndReason,
    duration_seconds: Option<i64>,
) -> Result<bool, MeetingError> {
    let duration_seconds: Option<i32> =
        duration_seconds.map(|d| i32::try_from(d.max(0)).unwrap_or(i32::MAX));
    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET status = 'composing', \
             ended_at = COALESCE(ended_at, now()), \
             end_reason = CASE \
                 WHEN COALESCE(end_reason, $2) = 'egress_lost' THEN 'egress_interrupted' \
                 ELSE COALESCE(end_reason, $2) \
             END, \
             duration_seconds = COALESCE( \
                 $3, \
                 duration_seconds, \
                 GREATEST(0, trunc(extract(epoch FROM (COALESCE(ended_at, now()) - started_at)))::integer) \
             ), \
             updated_at = now() \
         WHERE id = $1 \
           AND recorder_backend = 'rust' \
           AND status IN ('starting', 'recording', 'stopping') \
           AND EXISTS ( \
               SELECT 1 FROM meeting_recording_log_objects o WHERE o.recording_id = $1 \
           )",
    )
    .bind(recording_id)
    .bind(reason.as_str())
    .bind(duration_seconds)
    .execute(&mut *conn)
    .await?;
    if res.rows_affected() == 0 {
        return Ok(false);
    }

    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET status = 'done', owner = NULL, lease_until = NULL, updated_at = now() \
         WHERE recording_id = $1 AND kind = 'capture' AND status IN ('queued', 'running')",
    )
    .bind(recording_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO meeting_recording_jobs (recording_id, kind, org_id, status, deadline_at) \
         SELECT id, 'compose', org_id, 'queued', ended_at + interval '72 hours' \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(recording_id)
    .execute(&mut *conn)
    .await?;

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// Ends a capture whose recorder is gone. An `egress` row fails exactly as `to_failed` fails it.
/// An active `rust` row with a log object goes to `composing`, so the captured part is kept, and
/// one without fails. A `rust` row that is no longer active is left alone.
pub(crate) async fn end_capture(
    conn: &mut PgConnection,
    recording_id: Uuid,
    reason: RecordingEndReason,
    rule: ReasonRule,
) -> Result<bool, MeetingError> {
    let state: Option<(bool, bool, bool)> = sqlx::query_as(
        "SELECT recorder_backend = 'rust', \
                status IN ('starting', 'recording', 'stopping'), \
                EXISTS (SELECT 1 FROM meeting_recording_log_objects o WHERE o.recording_id = r.id) \
         FROM meeting_recordings r WHERE r.id = $1",
    )
    .bind(recording_id)
    .fetch_optional(&mut *conn)
    .await?;
    match state {
        None | Some((true, false, _)) => Ok(false),
        Some((true, true, true)) => to_composing(conn, recording_id, reason, None).await,
        Some((false, ..) | (true, true, false)) => {
            to_failed(conn, recording_id, reason, rule).await
        }
    }
}

/// Ends a capture for a worker that is not waited for any longer: `end_capture`, and the capture
/// job one fence higher. The worker names the old number, so its later calls find nothing.
pub(crate) async fn close_capture(
    conn: &mut PgConnection,
    recording_id: Uuid,
    reason: RecordingEndReason,
    rule: ReasonRule,
) -> Result<bool, MeetingError> {
    if !end_capture(conn, recording_id, reason, rule).await? {
        return Ok(false);
    }
    raise_fence(conn, recording_id, "capture").await?;
    Ok(true)
}

/// Gives up on a `composing` recording whose compose deadline has passed, and locks out the
/// worker of a run that is still going.
pub(crate) async fn close_overdue_compose(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<bool, MeetingError> {
    if !composing_to_failed(conn, recording_id, DEADLINE_PASSED).await? {
        return Ok(false);
    }
    raise_fence(conn, recording_id, "compose").await?;
    Ok(true)
}

async fn raise_fence(
    conn: &mut PgConnection,
    recording_id: Uuid,
    kind: &str,
) -> Result<(), MeetingError> {
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET fence = fence + 1, updated_at = now() \
         WHERE recording_id = $1 AND kind = $2",
    )
    .bind(recording_id)
    .bind(kind)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Takes the file of a compose run: the row holds that run's key and waits for the hash worker
/// with a fresh count of attempts, and the compose job is `done`. A key that is not a run key of
/// this recording, or a size of zero, is an error and writes nothing.
pub(crate) async fn composing_to_processing(
    conn: &mut PgConnection,
    recording_id: Uuid,
    output_key: &str,
    size_bytes: i64,
    duration_seconds: Option<i64>,
) -> Result<bool, MeetingError> {
    let org_id: Option<Uuid> =
        sqlx::query_scalar("SELECT org_id FROM meeting_recordings WHERE id = $1")
            .bind(recording_id)
            .fetch_optional(&mut *conn)
            .await?;
    let Some(org_id) = org_id else {
        return Ok(false);
    };
    if size_bytes <= 0 {
        return Err(refused("recording size_bytes must be positive"));
    }
    if !is_recording_output_key(output_key, org_id, recording_id) {
        return Err(refused("not an output key of this recording"));
    }
    let duration_seconds: Option<i32> =
        duration_seconds.map(|d| i32::try_from(d.max(0)).unwrap_or(i32::MAX));

    let res = sqlx::query(
        "UPDATE meeting_recordings \
         SET status = 'processing', \
             storage_key = $2, \
             size_bytes = $3, \
             duration_seconds = COALESCE($4, duration_seconds), \
             processing_attempts = 0, \
             processing_lease_until = NULL, \
             processing_next_at = now(), \
             updated_at = now() \
         WHERE id = $1 AND recorder_backend = 'rust' AND status = 'composing'",
    )
    .bind(recording_id)
    .bind(output_key)
    .bind(size_bytes)
    .bind(duration_seconds)
    .execute(&mut *conn)
    .await?;
    if res.rows_affected() == 0 {
        return Ok(false);
    }

    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET status = 'done', owner = NULL, lease_until = NULL, updated_at = now() \
         WHERE recording_id = $1 AND kind = 'compose' AND status IN ('queued', 'running')",
    )
    .bind(recording_id)
    .execute(&mut *conn)
    .await?;

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// Hands a file the hash worker rejected back to the composer. Fenced on the hash worker's
/// `claim`, the attempt and its lease in microseconds, as `fail_claimed_processing` is. `None` is
/// for a row whose last attempt never came back. Only before the compose deadline: at the deadline
/// and after it the row may only fail. The compose job waits `retry_delay`, counts one more full
/// try and remembers its first failure.
pub(crate) async fn processing_to_composing(
    conn: &mut PgConnection,
    recording_id: Uuid,
    claim: Option<(i32, i64)>,
    retry_delay: Duration,
) -> Result<bool, MeetingError> {
    let res = sqlx::query(
        "UPDATE meeting_recordings r \
         SET status = 'composing', \
             processing_lease_until = NULL, \
             processing_next_at = NULL, \
             updated_at = now() \
         WHERE r.id = $1 \
           AND r.recorder_backend = 'rust' \
           AND r.status = 'processing' \
           AND ( \
               $2::integer IS NULL \
               OR ( \
                   r.processing_attempts = $2 \
                   AND (extract(epoch FROM r.processing_lease_until) * 1000000)::bigint = $3 \
               ) \
           ) \
           AND EXISTS ( \
               SELECT 1 FROM meeting_recording_jobs j \
               WHERE j.recording_id = r.id AND j.kind = 'compose' AND now() < j.deadline_at \
           )",
    )
    .bind(recording_id)
    .bind(claim.map(|(attempt, _)| attempt))
    .bind(claim.map(|(_, lease_until_us)| lease_until_us))
    .execute(&mut *conn)
    .await?;
    if res.rows_affected() == 0 {
        return Ok(false);
    }

    requeue_compose(
        conn,
        recording_id,
        retry_delay,
        OUTPUT_REJECTED,
        RunEnd::FullTry,
    )
    .await?;

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// How long the next compose run waits after the `full_tries`th full try of its job. The same log
/// mostly gives the same file, and one compose runs at a time, so after three tries the wait is
/// long. A claim that was no full try does not count here: see [`RunEnd`].
pub(crate) const fn compose_again_delay(full_tries: i32) -> Duration {
    const MINUTE: u64 = 60;
    Duration::from_secs(match full_tries {
        ..=1 => MINUTE,
        2 => 5 * MINUTE,
        3 => 15 * MINUTE,
        _ => 12 * 60 * MINUTE,
    })
}

/// What a compose run that gave no usable file says about its job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunEnd {
    /// The run went all the way and its file is no good. It is one of the job's full tries, and
    /// the file is late.
    FullTry,
    /// The run could not do its work, and the file is late because of it.
    Late,
    /// The run could not do its work for a reason that says nothing about this recording.
    Unrelated,
}

/// Puts the compose job back in the queue after a run that gave no usable file: nobody owns it,
/// it is due after `delay`, and `last_error` says why. `end` says whether the run counts as a
/// full try and whether the job remembers it as its first failure. The caller holds the
/// recording.
pub(crate) async fn requeue_compose(
    conn: &mut PgConnection,
    recording_id: Uuid,
    delay: Duration,
    last_error: &str,
    end: RunEnd,
) -> Result<(), MeetingError> {
    let delay_ms = i64::try_from(delay.as_millis()).unwrap_or(i64::MAX);
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET status = 'queued', \
             owner = NULL, \
             lease_until = NULL, \
             next_at = now() + ($2 * interval '1 millisecond'), \
             last_error = $3, \
             full_tries = full_tries + $5, \
             first_failed_at = CASE WHEN $4 THEN COALESCE(first_failed_at, now()) \
                                    ELSE first_failed_at END, \
             updated_at = now() \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(recording_id)
    .bind(delay_ms)
    .bind(last_error)
    .bind(end != RunEnd::Unrelated)
    .bind(i32::from(end == RunEnd::FullTry))
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Gives up on a `composing` recording: `failed` with reason `processing_failed`, the compose job
/// `failed` with `last_error`, which is a fixed code and never free text.
pub(crate) async fn composing_to_failed(
    conn: &mut PgConnection,
    recording_id: Uuid,
    last_error: &str,
) -> Result<bool, MeetingError> {
    let is_code = (1..=64).contains(&last_error.len())
        && last_error
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if !is_code {
        return Err(refused("a job error must be a fixed code"));
    }
    let org_id: Option<Uuid> = sqlx::query_scalar(
        "UPDATE meeting_recordings \
         SET status = 'failed', \
             end_reason = 'processing_failed', \
             processing_lease_until = NULL, \
             processing_next_at = NULL, \
             updated_at = now() \
         WHERE id = $1 AND recorder_backend = 'rust' AND status = 'composing' \
         RETURNING org_id",
    )
    .bind(recording_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(org_id) = org_id else {
        return Ok(false);
    };
    settle_ended_recording(conn, recording_id, org_id, Some(last_error)).await?;

    emit_recording_changed(conn, recording_id).await?;
    Ok(true)
}

/// What a `rust` recording leaves when it becomes `ready` or `failed`, in the transaction of that
/// move: a job that is still open is closed as `failed` (the compose job with `compose_error`),
/// the key row and the log object rows go, and a purge row asks for the stored objects.
pub(super) async fn settle_ended_recording(
    conn: &mut PgConnection,
    recording_id: Uuid,
    org_id: Uuid,
    compose_error: Option<&str>,
) -> Result<(), MeetingError> {
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET status = 'failed', \
             owner = NULL, \
             lease_until = NULL, \
             last_error = CASE WHEN kind = 'compose' THEN COALESCE($2, last_error) ELSE last_error END, \
             updated_at = now() \
         WHERE recording_id = $1 AND status IN ('queued', 'running')",
    )
    .bind(recording_id)
    .bind(compose_error)
    .execute(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM meeting_recording_log_keys WHERE recording_id = $1")
        .bind(recording_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM meeting_recording_log_objects WHERE recording_id = $1")
        .bind(recording_id)
        .execute(&mut *conn)
        .await?;
    write_purge_row(conn, recording_id, org_id).await
}

/// Asks the purge to remove every stored object of this recording that no row and no blob owns.
/// A row that is already there starts again with a higher version. The delete trigger
/// `record_meeting_recording_purge` holds the same statement: change both together.
pub(crate) async fn write_purge_row(
    conn: &mut PgConnection,
    recording_id: Uuid,
    org_id: Uuid,
) -> Result<(), MeetingError> {
    sqlx::query(
        "INSERT INTO meeting_recording_purges (recording_id, org_id) \
         VALUES ($1, $2) \
         ON CONFLICT (recording_id) DO UPDATE \
             SET next_at = now(), \
                 passes = 0, \
                 empty_passes = 0, \
                 armed_at = now(), \
                 version = meeting_recording_purges.version + 1, \
                 updated_at = now()",
    )
    .bind(recording_id)
    .bind(org_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_compose_tries_come_soon_and_the_later_ones_twice_a_day() {
        for (runs, minutes) in [(0, 1), (1, 1), (2, 5), (3, 15), (4, 720), (90, 720)] {
            assert_eq!(
                compose_again_delay(runs),
                Duration::from_secs(minutes * 60),
                "{runs}"
            );
        }
    }
}
