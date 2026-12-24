//! PostgreSQL tests for the limits a `rust` recording meets at its start: the raw logs that are
//! stored, and the recorded time that waits to be put together.

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::{
    MAX_STORED_LOG_BYTES, MAX_WAITING_COMPOSE_SECONDS, MeetingError, RecordingStatus,
    check_rust_start_limits,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    composed_recording, composing_recording, rust_recording_in,
};
use crate::recordings_support::setup_live_meeting;

/// The largest log object the table takes: 64 MiB.
const OBJECT_BYTES: i64 = 67_108_864;

async fn check(pool: &PgPool) -> Result<(), MeetingError> {
    let mut tx = pool.begin().await.unwrap();
    check_rust_start_limits(&mut tx).await
}

fn assert_queue_full(result: Result<(), MeetingError>, label: &str) {
    let err = result.expect_err(label);
    assert!(
        matches!(err, MeetingError::RecordingQueueFull),
        "{label}: {err:?}"
    );
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::RecordingQueueFull, "{label}");
    assert_eq!(api.status(), 503, "{label}");
    assert_eq!(api.retry_after(), Some(300), "{label}");
}

async fn set_log_object_bytes(pool: &PgPool, recording_id: Uuid, seq: i32, bytes: i64) {
    sqlx::query(
        "INSERT INTO meeting_recording_log_objects \
             (recording_id, org_id, fence, seq, first_us, last_us, bytes, sha256) \
         SELECT id, org_id, 9, $2, 1000, 2000, $3, $4 FROM meeting_recordings WHERE id = $1 \
         ON CONFLICT (recording_id, fence, seq) DO UPDATE SET bytes = EXCLUDED.bytes",
    )
    .bind(recording_id)
    .bind(seq)
    .bind(bytes)
    .bind(vec![9_u8; 32])
    .execute(pool)
    .await
    .unwrap();
}

async fn set_duration(pool: &PgPool, recording_id: Uuid, seconds: i64) {
    sqlx::query("UPDATE meeting_recordings SET duration_seconds = $2 WHERE id = $1")
        .bind(recording_id)
        .bind(i32::try_from(seconds).unwrap())
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_start_is_refused_at_and_above_the_limit_of_stored_logs() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    assert_eq!(MAX_STORED_LOG_BYTES, 48 * 1024 * 1024 * 1024);

    // Nothing stored.
    check(&db.pool).await.unwrap();

    // The logs of two recordings count together: all but one object in the first one.
    let first = composing_recording(&db.pool, &fix).await;
    let second = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    let stored: i64 =
        sqlx::query_scalar("SELECT sum(bytes)::bigint FROM meeting_recording_log_objects")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let full_objects = MAX_STORED_LOG_BYTES / OBJECT_BYTES - 1;
    sqlx::query(
        "INSERT INTO meeting_recording_log_objects \
             (recording_id, org_id, fence, seq, first_us, last_us, bytes, sha256) \
         SELECT r.id, r.org_id, 8, n, 1000, 2000, $2, $3 \
         FROM meeting_recordings r, generate_series(1, $4::integer) n WHERE r.id = $1",
    )
    .bind(first)
    .bind(OBJECT_BYTES)
    .bind(vec![9_u8; 32])
    .bind(i32::try_from(full_objects).unwrap())
    .execute(&db.pool)
    .await
    .unwrap();

    // One byte below the limit.
    set_log_object_bytes(&db.pool, second, 0, OBJECT_BYTES - stored - 1).await;
    check(&db.pool).await.unwrap();

    // At the limit.
    set_log_object_bytes(&db.pool, second, 0, OBJECT_BYTES - stored).await;
    assert_queue_full(check(&db.pool).await, "at the limit");

    // Above it.
    set_log_object_bytes(&db.pool, second, 1, 1).await;
    assert_queue_full(check(&db.pool).await, "above the limit");

    // A recording that ended gives its share back with its log object rows.
    sqlx::query("DELETE FROM meeting_recording_log_objects WHERE recording_id = $1")
        .bind(second)
        .execute(&db.pool)
        .await
        .unwrap();
    check(&db.pool).await.unwrap();

    db.finish().await;
}

#[tokio::test]
async fn a_start_is_refused_at_and_above_the_limit_of_waiting_compose_work() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    assert_eq!(MAX_WAITING_COMPOSE_SECONDS, 8 * 60 * 60);

    let first = composing_recording(&db.pool, &fix).await;
    let second = composing_recording(&db.pool, &fix).await;
    // A recording whose file is already there no longer waits for a compose run.
    let composed = composed_recording(&db.pool, &fix, 1).await;
    set_duration(&db.pool, composed, MAX_WAITING_COMPOSE_SECONDS).await;
    let half = MAX_WAITING_COMPOSE_SECONDS / 2;
    set_duration(&db.pool, first, half).await;

    // One second below the limit.
    set_duration(&db.pool, second, half - 1).await;
    check(&db.pool).await.unwrap();

    // At the limit.
    set_duration(&db.pool, second, half).await;
    assert_queue_full(check(&db.pool).await, "at the limit");

    // Above it.
    set_duration(&db.pool, second, half + 1).await;
    assert_queue_full(check(&db.pool).await, "above the limit");

    // Once one of them is deleted, the next recording may start.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(second)
        .execute(&db.pool)
        .await
        .unwrap();
    check(&db.pool).await.unwrap();

    db.finish().await;
}
