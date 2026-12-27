//! Helpers for the tests of a recording whose file is put together after the capture: a `rust`
//! recording, its job rows, its log object rows, its key row and its purge row.

use std::time::Duration;

use achilles_meetings::recordings_for_test::{
    NewRecording, ReasonRule, claim_processing_attempt, composing_to_failed,
    composing_to_processing, end_capture, insert_starting_rust, lock_recording,
    processing_to_composing, recording_output_key, to_composing, to_recording, to_stopping,
};
use achilles_meetings::{MeetingError, RecordingEndReason, RecordingStatus};
use sqlx::{AssertSqlSafe, PgPool, Row};
use uuid::Uuid;

use crate::recordings_support::RecordingFixture;

pub const KEY_SALT: [u8; 32] = [7; 32];
pub const MASTER_KEY_ID: &str = "0a1b2c3d";

/// The tables only a `rust` recording writes.
pub const WORK_TABLES: [&str; 4] = [
    "meeting_recording_jobs",
    "meeting_recording_log_objects",
    "meeting_recording_log_keys",
    "meeting_recording_purges",
];

pub async fn rows_in(pool: &PgPool, table: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn rows_of(pool: &PgPool, table: &str, recording_id: Uuid) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM {table} WHERE recording_id = $1"
    )))
    .bind(recording_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Starts a `rust` recording of the fixture's meeting, as the start handler will: in one
/// transaction with the key row and the capture job.
pub async fn start_rust_recording(pool: &PgPool, fix: &RecordingFixture) -> Uuid {
    let id = Uuid::now_v7();
    let mut tx = pool.begin().await.unwrap();
    let inserted = insert_starting_rust(
        &mut tx,
        &NewRecording {
            id,
            org_id: fix.org_id,
            meeting_id: fix.meeting_id,
            session_number: fix.session_number,
            livekit_room_name: fix.room_name.clone(),
            started_by: Some(fix.host_id),
        },
        &KEY_SALT,
        MASTER_KEY_ID,
    )
    .await
    .unwrap();
    assert!(inserted, "expected the rust recording to start");
    tx.commit().await.unwrap();
    id
}

/// A `rust` recording in one of the three active states.
pub async fn rust_recording_in(
    pool: &PgPool,
    fix: &RecordingFixture,
    status: RecordingStatus,
) -> Uuid {
    let id = start_rust_recording(pool, fix).await;
    let mut tx = pool.begin().await.unwrap();
    match status {
        RecordingStatus::Starting => {}
        RecordingStatus::Recording => {
            assert!(to_recording(&mut tx, id).await.unwrap());
        }
        RecordingStatus::Stopping => {
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_stopping(&mut tx, id, RecordingEndReason::HostStopped)
                    .await
                    .unwrap()
            );
        }
        other => panic!("{other:?} is not an active state"),
    }
    tx.commit().await.unwrap();
    id
}

/// Writes the row of one stored log object, as the capture worker's call will.
pub async fn add_log_object(pool: &PgPool, recording_id: Uuid, fence: i64, seq: i32) {
    sqlx::query(
        "INSERT INTO meeting_recording_log_objects \
             (recording_id, org_id, fence, seq, first_us, last_us, bytes, sha256) \
         SELECT id, org_id, $2, $3, 1000, 2000, 4096, $4 FROM meeting_recordings WHERE id = $1",
    )
    .bind(recording_id)
    .bind(fence)
    .bind(seq)
    .bind(vec![9_u8; 32])
    .execute(pool)
    .await
    .unwrap();
}

pub async fn run_to_composing(
    pool: &PgPool,
    recording_id: Uuid,
    reason: RecordingEndReason,
    duration_seconds: Option<i64>,
) -> bool {
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id).await.unwrap();
    let changed = to_composing(&mut tx, recording_id, reason, duration_seconds)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    changed
}

pub async fn run_end_capture(
    pool: &PgPool,
    recording_id: Uuid,
    reason: RecordingEndReason,
    rule: ReasonRule,
) -> bool {
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id).await.unwrap();
    let changed = end_capture(&mut tx, recording_id, reason, rule)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    changed
}

pub async fn run_composing_to_processing(
    pool: &PgPool,
    recording_id: Uuid,
    output_key: &str,
    size_bytes: i64,
    duration_seconds: Option<i64>,
) -> Result<bool, MeetingError> {
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id).await.unwrap();
    let changed = composing_to_processing(
        &mut tx,
        recording_id,
        output_key,
        size_bytes,
        duration_seconds,
    )
    .await?;
    tx.commit().await.unwrap();
    Ok(changed)
}

pub async fn run_processing_to_composing(
    pool: &PgPool,
    recording_id: Uuid,
    claim: (i32, i64),
    retry_delay: Duration,
) -> bool {
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id).await.unwrap();
    let changed = processing_to_composing(&mut tx, recording_id, claim.0, claim.1, retry_delay)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    changed
}

pub async fn run_composing_to_failed(pool: &PgPool, recording_id: Uuid, code: &str) -> bool {
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id).await.unwrap();
    let changed = composing_to_failed(&mut tx, recording_id, code)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    changed
}

/// Claims the next hash attempt of a `processing` row, as the hash worker does, and returns the
/// attempt number with the lease the claim is fenced on.
pub async fn claim_hash_attempt(pool: &PgPool, recording_id: Uuid) -> (i32, i64) {
    let attempts: i32 =
        sqlx::query_scalar("SELECT processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(recording_id)
            .fetch_one(pool)
            .await
            .unwrap();
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id).await.unwrap();
    let claim = claim_processing_attempt(&mut tx, recording_id, attempts, Duration::from_secs(60))
        .await
        .unwrap()
        .expect("a due processing row is claimed");
    tx.commit().await.unwrap();
    claim
}

/// A `rust` recording whose capture ended with one log object: `composing`.
pub async fn composing_recording(pool: &PgPool, fix: &RecordingFixture) -> Uuid {
    let id = rust_recording_in(pool, fix, RecordingStatus::Recording).await;
    add_log_object(pool, id, 1, 0).await;
    assert!(run_to_composing(pool, id, RecordingEndReason::HostStopped, None).await);
    id
}

/// A `rust` recording whose compose run `fence` reported its file: `processing` under that run's key.
pub async fn composed_recording(pool: &PgPool, fix: &RecordingFixture, fence: i64) -> Uuid {
    let id = composing_recording(pool, fix).await;
    let key = recording_output_key(fix.org_id, id, fence);
    assert!(
        run_composing_to_processing(pool, id, &key, 8192, Some(30))
            .await
            .unwrap()
    );
    id
}

/// One job row, with its times reduced to what a test compares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JobState {
    pub org_id: Uuid,
    pub status: String,
    pub fence: i64,
    pub attempts: i32,
    pub has_owner: bool,
    pub has_lease: bool,
    pub last_error: Option<String>,
    pub has_first_failed: bool,
    /// Whether `deadline_at` is the end of the capture plus 72 hours. `None` without a deadline.
    pub deadline_is_end_plus_72h: Option<bool>,
}

pub async fn job_of(pool: &PgPool, recording_id: Uuid, kind: &str) -> Option<JobState> {
    let row = sqlx::query(
        "SELECT j.org_id, j.status, j.fence, j.attempts, \
                j.owner IS NOT NULL AS has_owner, \
                j.lease_until IS NOT NULL AS has_lease, \
                j.last_error, \
                j.first_failed_at IS NOT NULL AS has_first_failed, \
                j.deadline_at = r.ended_at + interval '72 hours' AS deadline_ok \
         FROM meeting_recording_jobs j \
         JOIN meeting_recordings r ON r.id = j.recording_id \
         WHERE j.recording_id = $1 AND j.kind = $2",
    )
    .bind(recording_id)
    .bind(kind)
    .fetch_optional(pool)
    .await
    .unwrap()?;
    Some(JobState {
        org_id: row.try_get("org_id").unwrap(),
        status: row.try_get("status").unwrap(),
        fence: row.try_get("fence").unwrap(),
        attempts: row.try_get("attempts").unwrap(),
        has_owner: row.try_get("has_owner").unwrap(),
        has_lease: row.try_get("has_lease").unwrap(),
        last_error: row.try_get("last_error").unwrap(),
        has_first_failed: row.try_get("has_first_failed").unwrap(),
        deadline_is_end_plus_72h: row.try_get("deadline_ok").unwrap(),
    })
}

/// One purge row, with its times reduced to what a test compares.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PurgeState {
    pub version: i64,
    pub passes: i32,
    pub empty_passes: i32,
    pub is_due: bool,
    pub armed_at_us: i64,
}

pub async fn purge_of(pool: &PgPool, recording_id: Uuid) -> Option<PurgeState> {
    let row = sqlx::query(
        "SELECT version, passes, empty_passes, next_at <= now() AS is_due, \
                (extract(epoch FROM armed_at) * 1000000)::bigint AS armed_at_us \
         FROM meeting_recording_purges WHERE recording_id = $1",
    )
    .bind(recording_id)
    .fetch_optional(pool)
    .await
    .unwrap()?;
    Some(PurgeState {
        version: row.try_get("version").unwrap(),
        passes: row.try_get("passes").unwrap(),
        empty_passes: row.try_get("empty_passes").unwrap(),
        is_due: row.try_get("is_due").unwrap(),
        armed_at_us: row.try_get("armed_at_us").unwrap(),
    })
}

/// Makes a purge row look as passes leave it: counted, waiting for a later turn and written an
/// hour ago. Returns that state.
pub async fn age_purge_row(pool: &PgPool, recording_id: Uuid) -> PurgeState {
    sqlx::query(
        "UPDATE meeting_recording_purges \
         SET passes = 3, empty_passes = 1, next_at = now() + interval '1 day', \
             armed_at = armed_at - interval '1 hour' \
         WHERE recording_id = $1",
    )
    .bind(recording_id)
    .execute(pool)
    .await
    .unwrap();
    let aged = purge_of(pool, recording_id)
        .await
        .expect("a purge row to age");
    assert_eq!((aged.passes, aged.empty_passes, aged.is_due), (3, 1, false));
    aged
}

/// A purge row that was written again: one version up, its turn now, its counts at zero and a
/// later `armed_at`.
pub async fn assert_purge_written_again(
    pool: &PgPool,
    recording_id: Uuid,
    before: &PurgeState,
    label: &str,
) {
    let after = purge_of(pool, recording_id)
        .await
        .unwrap_or_else(|| panic!("{label}: purge row"));
    assert_eq!(after.version, before.version + 1, "{label}: version");
    assert_eq!(
        (after.passes, after.empty_passes, after.is_due),
        (0, 0, true),
        "{label}: counters"
    );
    assert!(after.armed_at_us > before.armed_at_us, "{label}: armed_at");
}

/// What is left of a recording's key and log once the recording ended or was deleted: no key row,
/// no log object row, and the purge row, written `version` times.
pub async fn assert_log_settled(pool: &PgPool, recording_id: Uuid, version: i64, label: &str) {
    assert_eq!(
        rows_of(pool, "meeting_recording_log_keys", recording_id).await,
        0,
        "{label}: key row"
    );
    assert_eq!(
        rows_of(pool, "meeting_recording_log_objects", recording_id).await,
        0,
        "{label}: log object rows"
    );
    assert_eq!(
        purge_of(pool, recording_id)
            .await
            .map(|purge| purge.version),
        Some(version),
        "{label}: purge row"
    );
}

/// Events of one recording in the outbox, by type.
pub async fn events_of(pool: &PgPool, recording_id: Uuid, event_type: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events \
         WHERE event_type = $2 AND payload->>'recordingId' = $1",
    )
    .bind(recording_id.hyphenated().to_string())
    .bind(event_type)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The payload of the newest `meeting.recording_changed` event of a recording.
pub async fn last_changed_payload(pool: &PgPool, recording_id: Uuid) -> serde_json::Value {
    sqlx::query_scalar(
        "SELECT payload FROM outbox_events \
         WHERE event_type = 'meeting.recording_changed' AND payload->>'recordingId' = $1 \
         ORDER BY id DESC LIMIT 1",
    )
    .bind(recording_id.hyphenated().to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}
