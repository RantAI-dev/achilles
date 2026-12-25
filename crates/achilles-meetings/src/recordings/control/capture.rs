//! The calls of a capture worker: it claims the capture job of a recording, renews its lease
//! while it records, reports every log object it stored and ends the capture.

use sqlx::PgConnection;
use uuid::Uuid;

use super::types::{CAPTURE_LEASE_SECONDS, MAX_LOG_OBJECT_SEQ, MAX_RAW_LOG_BYTES};
use super::{
    CAPTURE, CaptureEnd, CaptureGrant, ConsentView, ControlError, KeyState, Lease, LimitKind,
    LogObjectMeta, RUNNING, RecorderControl, check_owner, extend_lease, lock_job, log_prefix,
    read_consent_view, read_log_objects, settle,
};
use crate::recordings::log_crypto::{MAX_LOG_OBJECTS_PER_RECORDING, MAX_SEALED_LOG_OBJECT_BYTES};
use crate::recordings::transitions::{
    ReasonRule, lock_recording, raise_missing_marks, to_composing, to_failed, to_recording,
};
use crate::recordings::types::{RecordingEndReason, RecordingStatus};

/// One statement takes the job, so two workers never hold the same one: a job that waits, or
/// one whose worker let its lease run out. The new fence locks an earlier worker out.
const CLAIM_SQL: &str = "\
    UPDATE meeting_recording_jobs j \
    SET fence = j.fence + 1, \
        attempts = j.attempts + 1, \
        status = 'running', \
        owner = $1, \
        lease_until = clock_timestamp() + ($2 * interval '1 second'), \
        updated_at = now() \
    WHERE j.kind = 'capture' \
      AND j.recording_id = ( \
          SELECT c.recording_id FROM meeting_recording_jobs c \
          WHERE c.kind = 'capture' \
            AND ((c.status = 'queued' AND c.next_at <= clock_timestamp()) \
              OR (c.status = 'running' AND c.lease_until < clock_timestamp())) \
          ORDER BY c.next_at, c.recording_id \
          LIMIT 1 \
          FOR UPDATE SKIP LOCKED \
      ) \
    RETURNING j.recording_id, j.org_id, j.fence, j.consent_seq, j.consent_view_seq, \
              (extract(epoch FROM clock_timestamp()) * 1000000)::bigint";

/// Whether a capture should end: its recording was stopped, or the meeting no longer runs in
/// the room that is recorded. Reads without a lock.
const SHOULD_STOP_SQL: &str = "\
    SELECT r.meeting_id, r.livekit_room_name, \
           r.status = 'stopping' \
               OR NOT COALESCE(m.status = 'live' AND m.livekit_room_name = r.livekit_room_name, false) \
    FROM meeting_recordings r \
    LEFT JOIN meetings m ON m.id = r.meeting_id AND m.org_id = r.org_id \
    WHERE r.id = $1";

impl RecorderControl {
    /// Takes a capture job that waits for a recorder, or one whose recorder is gone. `None`
    /// when there is none. A job whose log key this process can not derive is not taken: the
    /// call writes nothing and answers [`ControlError::KeyMissing`].
    pub async fn claim_capture(&self, owner: &str) -> Result<Option<CaptureGrant>, ControlError> {
        check_owner(owner)?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let answer = self.claim_capture_in(&mut tx, owner).await;
        settle(tx, answer).await
    }

    async fn claim_capture_in(
        &self,
        conn: &mut PgConnection,
        owner: &str,
    ) -> Result<Option<CaptureGrant>, ControlError> {
        let claimed: Option<(Uuid, Uuid, i64, i64, i64, i64)> = sqlx::query_as(CLAIM_SQL)
            .bind(owner)
            .bind(CAPTURE_LEASE_SECONDS)
            .fetch_optional(&mut *conn)
            .await?;
        let Some((recording_id, org_id, fence, consent_seq, consent_view_seq, server_now_us)) =
            claimed
        else {
            return Ok(None);
        };
        let KeyState::Usable(log_key) = self.read_log_key(conn, recording_id).await? else {
            return Err(ControlError::KeyMissing);
        };
        let recording: Option<(Uuid, String, bool)> = sqlx::query_as(SHOULD_STOP_SQL)
            .bind(recording_id)
            .fetch_optional(&mut *conn)
            .await?;
        let Some((meeting_id, room_name, stop_requested)) = recording else {
            // A job row can not outlive its recording. Nothing is claimed.
            return Err(ControlError::Unavailable(
                "the claimed capture job has no recording".to_owned(),
            ));
        };
        let objects = read_log_objects(conn, recording_id).await?;
        Ok(Some(CaptureGrant {
            recording_id,
            lease: Lease {
                fence,
                server_now_us,
                stop_requested,
                consent_seq,
                consent_view_seq,
            },
            org_id,
            meeting_id,
            room_name,
            log_prefix: log_prefix(org_id, recording_id),
            log_key,
            objects,
        }))
    }

    /// Keeps the capture job for another lease. The first renew with `joined` says that the
    /// recorder is in the room: from then on the recording is `recording`.
    pub async fn renew_capture(
        &self,
        recording_id: Uuid,
        fence: i64,
        joined: bool,
    ) -> Result<Lease, ControlError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let answer = renew_in(&mut tx, recording_id, fence, joined).await;
        if let Some(lease) = settle(tx, answer).await? {
            return Ok(lease);
        }
        // The recorder says for the first time that it is in the room. That may change the
        // status of the recording, so this once the recording's locks are taken before the job.
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let answer = first_joined_renew_in(&mut tx, recording_id, fence).await;
        settle(tx, answer).await
    }

    /// Who may be recorded, for the worker that holds the capture job.
    pub async fn consents(
        &self,
        recording_id: Uuid,
        fence: i64,
    ) -> Result<ConsentView, ControlError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let answer = async {
            lock_job(&mut tx, recording_id, CAPTURE, fence)
                .await?
                .running()?;
            read_consent_view(&mut tx, recording_id).await
        }
        .await;
        settle(tx, answer).await
    }

    /// Counts a stored log object. Called after the upload answered. The same object may be
    /// reported again. `consent_seq` is the number of the [`ConsentView`] the worker filtered
    /// the object with.
    pub async fn record_log_object(
        &self,
        recording_id: Uuid,
        fence: i64,
        meta: LogObjectMeta,
        consent_seq: i64,
    ) -> Result<(), ControlError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let answer = record_in(&mut tx, recording_id, fence, meta, consent_seq).await;
        settle(tx, answer).await
    }

    /// Ends the capture. With at least one log object the recording waits for its compose run,
    /// without one it fails. The same call again gets the same answer.
    pub async fn finish_capture(
        &self,
        recording_id: Uuid,
        fence: i64,
        end: CaptureEnd,
    ) -> Result<(), ControlError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let answer = finish_in(&mut tx, recording_id, fence, end).await;
        settle(tx, answer).await
    }
}

/// The renew that touches the job alone. `None` when the recorder reports for the first time
/// that it joined: the caller then takes the path that may start the recording.
async fn renew_in(
    conn: &mut PgConnection,
    recording_id: Uuid,
    fence: i64,
    joined: bool,
) -> Result<Option<Lease>, ControlError> {
    let job = lock_job(conn, recording_id, CAPTURE, fence)
        .await?
        .running()?;
    if joined && !job.has_joined {
        return Ok(None);
    }
    extend_lease(conn, recording_id, CAPTURE, CAPTURE_LEASE_SECONDS).await?;
    let recording: Option<(Uuid, String, bool)> = sqlx::query_as(SHOULD_STOP_SQL)
        .bind(recording_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some((_, _, stop_requested)) = recording else {
        return Err(ControlError::Lost);
    };
    Ok(Some(Lease {
        fence,
        server_now_us: job.now_us,
        stop_requested,
        consent_seq: job.consent_seq,
        consent_view_seq: job.consent_view_seq,
    }))
}

async fn first_joined_renew_in(
    conn: &mut PgConnection,
    recording_id: Uuid,
    fence: i64,
) -> Result<Lease, ControlError> {
    let Some(locked) = lock_recording(conn, recording_id).await? else {
        return Err(ControlError::Lost);
    };
    let job = lock_job(conn, recording_id, CAPTURE, fence)
        .await?
        .running()?;
    if !job.has_joined {
        // A recorder that joins a room whose meeting is over starts nothing. It is told to stop.
        if locked.meeting_is_live_in_room {
            to_recording(conn, recording_id).await?;
        }
        sqlx::query(
            "UPDATE meeting_recording_jobs SET joined_at = now(), updated_at = now() \
             WHERE recording_id = $1 AND kind = 'capture'",
        )
        .bind(recording_id)
        .execute(&mut *conn)
        .await?;
    }
    extend_lease(conn, recording_id, CAPTURE, CAPTURE_LEASE_SECONDS).await?;
    Ok(Lease {
        fence,
        server_now_us: job.now_us,
        stop_requested: locked.row.status == RecordingStatus::Stopping
            || !locked.meeting_is_live_in_room,
        consent_seq: job.consent_seq,
        consent_view_seq: job.consent_view_seq,
    })
}

async fn record_in(
    conn: &mut PgConnection,
    recording_id: Uuid,
    fence: i64,
    meta: LogObjectMeta,
    consent_seq: i64,
) -> Result<(), ControlError> {
    // The recording row comes before the job, as in every other path. The new row only needs
    // the recording to stay, which a key share lock gives without holding up anything but a
    // delete. An object that raises a mark also writes to the recording, so it takes the lock
    // of that write here: taking it later, with the job already held, could close a lock cycle.
    let raises_mark = meta.missing.people || meta.missing.pictures;
    let lock_sql = if raises_mark {
        "SELECT org_id FROM meeting_recordings WHERE id = $1 FOR NO KEY UPDATE"
    } else {
        "SELECT org_id FROM meeting_recordings WHERE id = $1 FOR KEY SHARE"
    };
    let org_id: Option<Uuid> = sqlx::query_scalar(lock_sql)
        .bind(recording_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(org_id) = org_id else {
        return Err(ControlError::Lost);
    };
    let job = lock_job(conn, recording_id, CAPTURE, fence)
        .await?
        .running()?;

    let seq = i32::try_from(meta.seq)
        .ok()
        .filter(|seq| *seq <= MAX_LOG_OBJECT_SEQ)
        .ok_or(ControlError::Limit(LimitKind::TooManyObjects))?;
    let known: Option<Vec<u8>> = sqlx::query_scalar(
        "SELECT sha256 FROM meeting_recording_log_objects \
         WHERE recording_id = $1 AND fence = $2 AND seq = $3",
    )
    .bind(recording_id)
    .bind(fence)
    .bind(seq)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(known) = known {
        // A position holds one object for good. The same object again is the same report. Any
        // other object under that position was not written by the worker the position belongs to.
        if known != meta.sha256 {
            return Err(ControlError::Lost);
        }
        raise_missing_marks(
            conn,
            recording_id,
            meta.missing.people,
            meta.missing.pictures,
        )
        .await?;
        return Ok(());
    }

    if consent_seq != job.consent_seq {
        return Err(ControlError::ConsentChanged);
    }
    let bytes = i64::try_from(meta.bytes)
        .ok()
        .filter(|_| meta.bytes <= MAX_SEALED_LOG_OBJECT_BYTES as u64)
        .ok_or(ControlError::Limit(LimitKind::ObjectTooLarge))?;
    if bytes == 0 || meta.first_us < 0 || meta.last_us < meta.first_us {
        return Err(ControlError::Unavailable(
            "a log object has a size above zero and times that do not go backwards".to_owned(),
        ));
    }
    let (count, stored_bytes): (i64, i64) = sqlx::query_as(
        "SELECT count(*), COALESCE(sum(bytes), 0)::bigint \
         FROM meeting_recording_log_objects WHERE recording_id = $1",
    )
    .bind(recording_id)
    .fetch_one(&mut *conn)
    .await?;
    if count >= i64::from(MAX_LOG_OBJECTS_PER_RECORDING) {
        return Err(ControlError::Limit(LimitKind::TooManyObjects));
    }
    if stored_bytes.saturating_add(bytes) > MAX_RAW_LOG_BYTES {
        return Err(ControlError::Limit(LimitKind::RawLogFull));
    }

    sqlx::query(
        "INSERT INTO meeting_recording_log_objects \
             (recording_id, org_id, fence, seq, first_us, last_us, bytes, sha256) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(recording_id)
    .bind(org_id)
    .bind(fence)
    .bind(seq)
    .bind(meta.first_us)
    .bind(meta.last_us)
    .bind(bytes)
    .bind(meta.sha256.as_slice())
    .execute(&mut *conn)
    .await?;
    raise_missing_marks(
        conn,
        recording_id,
        meta.missing.people,
        meta.missing.pictures,
    )
    .await?;
    Ok(())
}

async fn finish_in(
    conn: &mut PgConnection,
    recording_id: Uuid,
    fence: i64,
    end: CaptureEnd,
) -> Result<(), ControlError> {
    let Some(locked) = lock_recording(conn, recording_id).await? else {
        return Err(ControlError::Lost);
    };
    let job = lock_job(conn, recording_id, CAPTURE, fence).await?;
    match job.status.as_str() {
        RUNNING => {}
        // The capture ended under this fence before: the worker asks again because the first
        // answer did not reach it. A capture that stored nothing ended as `failed`.
        "done" | "failed" => return Ok(()),
        _ => return Err(ControlError::Lost),
    }

    // A recording that was stopped keeps the reason of its stop. Otherwise the worker ended on
    // its own, and the row has to say why.
    let reason = if !locked.meeting_is_live_in_room {
        RecordingEndReason::MeetingEnded
    } else if log_is_full(conn, recording_id).await? {
        RecordingEndReason::MaxSize
    } else {
        RecordingEndReason::EgressLost
    };
    let duration_seconds = end.duration_ms.max(0) / 1000;
    if to_composing(conn, recording_id, reason, Some(duration_seconds)).await? {
        return Ok(());
    }
    // No log object: there is nothing to put together.
    if to_failed(conn, recording_id, reason, ReasonRule::KeepFirst).await? {
        return Ok(());
    }
    Err(ControlError::Unavailable(
        "the capture job runs, but its recording is not being recorded".to_owned(),
    ))
}

/// Whether the log could not take one more object of full size.
async fn log_is_full(conn: &mut PgConnection, recording_id: Uuid) -> Result<bool, ControlError> {
    let (count, stored_bytes): (i64, i64) = sqlx::query_as(
        "SELECT count(*), COALESCE(sum(bytes), 0)::bigint \
         FROM meeting_recording_log_objects WHERE recording_id = $1",
    )
    .bind(recording_id)
    .fetch_one(&mut *conn)
    .await?;
    let object_bytes = i64::try_from(MAX_SEALED_LOG_OBJECT_BYTES).unwrap_or(i64::MAX);
    Ok(count >= i64::from(MAX_LOG_OBJECTS_PER_RECORDING)
        || stored_bytes.saturating_add(object_bytes) > MAX_RAW_LOG_BYTES)
}
