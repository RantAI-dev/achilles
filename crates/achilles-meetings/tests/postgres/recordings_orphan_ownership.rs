//! PostgreSQL tests for which orphan keys the drain deletes from object storage. A row owns its
//! storage key in every state, except a `failed` row that ended more than 24 hours ago. The drain
//! must follow the same rule as `egress_gc`, so an old failed row's file is deleted with its entry,
//! while a young one keeps its file and its entry.

use achilles_meetings::recordings_for_test::{
    ProcessingInput, ReasonRule, lock_recording, to_failed, to_processing, to_ready, to_recording,
    to_stopping,
};
use achilles_meetings::{
    HashOutcome, RecordingEndReason, RecordingStatus, apply_livekit_webhook_event,
    drain_orphan_recording_keys, hash_once,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_hash_support::{FakeRecordingBlobStore, make_deps, storage_key_of};
use crate::recordings_support::{
    RecordingFixture, create_recording_in_status, recording_status_and_reason, setup_live_meeting,
};

/// A late `egress_ended` webhook for `egress_id` that wrote a file under `key`.
fn late_file_webhook(room: &str, key: &str, egress_id: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "id": format!("evt_{egress_id}"),
        "event": "egress_ended",
        "egressInfo": {
            "egressId": egress_id,
            "roomName": room,
            "status": "EGRESS_COMPLETE",
            "roomComposite": { "fileOutputs": [{ "filepath": key }] },
            "fileResults": [{
                "filename": key,
                "location": "https://s3.local/late.mp4",
                "size": 2048,
                "duration": "1000000000"
            }]
        }
    }))
    .unwrap()
}

/// Makes a failed recording end `hours_ago` hours back, the way an abandoned start leaves it: its
/// row still names the first job, which never became active.
async fn fail_recording_hours_ago(pool: &PgPool, rec_id: Uuid, reason: &str, hours_ago: i32) {
    sqlx::query(
        "UPDATE meeting_recordings \
         SET end_reason = $2, \
             egress_id = 'EG_first', \
             ended_at = now() - make_interval(hours => $3) \
         WHERE id = $1",
    )
    .bind(rec_id)
    .bind(reason)
    .bind(hours_ago)
    .execute(pool)
    .await
    .unwrap();
}

async fn orphan_entries(pool: &PgPool, key: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1")
        .bind(key)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A failed, abandoned-start recording whose unnamed job later wrote a file under its key: the
/// webhook stores the key as an orphan entry.
async fn abandoned_failed_recording_with_late_file(
    db: &TestDb,
    fix: &RecordingFixture,
    reason: &str,
    hours_ago: i32,
) -> (Uuid, String) {
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    fail_recording_hours_ago(&db.pool, rec_id, reason, hours_ago).await;
    let key = storage_key_of(&db.pool, rec_id).await;

    apply_livekit_webhook_event(
        &db.pool,
        &late_file_webhook(&fix.room_name, &key, "EG_unnamed"),
    )
    .await
    .unwrap();
    assert_eq!(orphan_entries(&db.pool, &key).await, 1);
    (rec_id, key)
}

#[tokio::test]
async fn abandoned_retry_file_of_a_failed_row_past_24_hours_is_deleted_with_its_entry() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let (rec_id, key) =
        abandoned_failed_recording_with_late_file(&db, &fix, "start_timeout", 25).await;

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    drain_orphan_recording_keys(&deps).await.unwrap();

    assert_eq!(store.delete_calls(), vec![key.clone()]);
    assert_eq!(orphan_entries(&db.pool, &key).await, 0);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn abandoned_retry_file_of_a_failed_row_under_24_hours_stays_for_a_later_drain() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let (rec_id, key) =
        abandoned_failed_recording_with_late_file(&db, &fix, "start_timeout", 1).await;

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    drain_orphan_recording_keys(&deps).await.unwrap();

    // The row still owns the key, so neither the file nor the entry goes; the entry waits for a
    // later drain, once the row is 24 hours old.
    assert!(store.delete_calls().is_empty());
    assert_eq!(orphan_entries(&db.pool, &key).await, 1);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn failed_start_failed_row_under_23_hours_recovers_to_processing_and_hashes_its_file() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    fail_recording_hours_ago(&db.pool, rec_id, "start_failed", 22).await;
    let key = storage_key_of(&db.pool, rec_id).await;
    sqlx::query("INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1)")
        .bind(&key)
        .execute(&db.pool)
        .await
        .unwrap();

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    drain_orphan_recording_keys(&deps).await.unwrap();
    assert!(store.delete_calls().is_empty());
    assert_eq!(orphan_entries(&db.pool, &key).await, 1);

    // A late `egress_ended` revives the row. `to_processing` accepts a failed row only within 23
    // hours of its end, so the drain's 24-hour rule and the revival never disagree about a file.
    let mut tx = db.pool.begin().await.unwrap();
    assert!(lock_recording(&mut tx, rec_id).await.unwrap().is_some());
    assert!(
        to_processing(
            &mut tx,
            rec_id,
            ProcessingInput {
                size_bytes: 2048,
                duration_seconds: Some(12),
                reason_if_unset: RecordingEndReason::EgressInterrupted,
            },
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();

    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Ready
    );
    assert!(store.delete_calls().is_empty());

    db.finish().await;
}

#[tokio::test]
async fn pending_retry_whose_late_answer_binds_the_job_keeps_its_file() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    // The first job failed to start, and its one retry is claimed but not answered yet.
    sqlx::query(
        "UPDATE meeting_recordings \
         SET egress_id = 'EG_first', start_failed_egress_id = 'EG_first', start_retry_started_at = now() \
         WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let key = storage_key_of(&db.pool, rec_id).await;

    // The retry's job writes a file before its answer is recorded: the key becomes an orphan entry.
    apply_livekit_webhook_event(
        &db.pool,
        &late_file_webhook(&fix.room_name, &key, "EG_late"),
    )
    .await
    .unwrap();
    assert_eq!(orphan_entries(&db.pool, &key).await, 1);

    // The late answer binds that job to the row, as `replace_retry_egress_id` does.
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_late' WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    drain_orphan_recording_keys(&deps).await.unwrap();

    assert!(store.delete_calls().is_empty());
    assert_eq!(orphan_entries(&db.pool, &key).await, 0);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Starting
    );

    db.finish().await;
}

#[tokio::test]
async fn failed_row_at_23_and_a_half_hours_is_not_revived_and_keeps_its_file() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    // Past the 23-hour revive window, still inside the 24-hour ownership window.
    sqlx::query(
        "UPDATE meeting_recordings \
         SET end_reason = 'start_failed', egress_id = 'EG_first', \
             ended_at = now() - interval '23 hours 30 minutes' \
         WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let key = storage_key_of(&db.pool, rec_id).await;
    sqlx::query("INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1)")
        .bind(&key)
        .execute(&db.pool)
        .await
        .unwrap();

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    drain_orphan_recording_keys(&deps).await.unwrap();
    assert!(store.delete_calls().is_empty());
    assert_eq!(orphan_entries(&db.pool, &key).await, 1);

    // `to_processing` refuses the revive, so the row stays failed.
    let mut tx = db.pool.begin().await.unwrap();
    assert!(lock_recording(&mut tx, rec_id).await.unwrap().is_some());
    assert!(
        !to_processing(
            &mut tx,
            rec_id,
            ProcessingInput {
                size_bytes: 2048,
                duration_seconds: Some(12),
                reason_if_unset: RecordingEndReason::EgressInterrupted,
            },
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Failed
    );

    // The row still owns the key, so a second drain keeps the file and the entry too.
    drain_orphan_recording_keys(&deps).await.unwrap();
    assert!(store.delete_calls().is_empty());
    assert_eq!(orphan_entries(&db.pool, &key).await, 1);

    db.finish().await;
}

/// Reads back the row's status and `ended_at` (epoch microseconds) on `conn`.
async fn row_status_and_ended_us(
    conn: &mut PgConnection,
    rec_id: Uuid,
) -> (RecordingStatus, Option<i64>) {
    let row = sqlx::query(
        "SELECT status, trunc(extract(epoch FROM ended_at) * 1000000)::bigint AS ended_us \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    let status_raw: String = row.try_get("status").unwrap();
    (
        RecordingStatus::parse(&status_raw).unwrap(),
        row.try_get("ended_us").unwrap(),
    )
}

/// A `failed` row that ended 23 hours and 1 minute ago, with a reason that a late file may revive,
/// stays failed under every transition that moves a recording to a live or processing state.
/// Only the 23-hour window refuses `to_processing` here, so it is the guard under test.
#[tokio::test]
async fn failed_row_over_23_hours_stays_failed_on_every_transition() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings \
         SET end_reason = 'egress_lost', ended_at = now() - interval '23 hours 1 minute' \
         WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let mut conn = db.pool.acquire().await.unwrap();
    let (status_before, ended_before) = row_status_and_ended_us(&mut conn, rec_id).await;
    drop(conn);
    assert_eq!(status_before, RecordingStatus::Failed);
    assert!(ended_before.is_some());

    // Each transition reports the refusal as `Ok(false)`, the result that is not a change, and
    // leaves the status and `ended_at` untouched.
    let mut tx = db.pool.begin().await.unwrap();
    assert!(lock_recording(&mut tx, rec_id).await.unwrap().is_some());
    assert!(
        !to_recording(&mut tx, rec_id).await.unwrap(),
        "to_recording moved a failed row to recording"
    );
    assert_eq!(
        row_status_and_ended_us(&mut tx, rec_id).await,
        (status_before, ended_before),
        "to_recording changed the row"
    );
    assert!(
        !to_stopping(&mut tx, rec_id, RecordingEndReason::MeetingEnded)
            .await
            .unwrap(),
        "to_stopping moved a failed row to stopping"
    );
    assert_eq!(
        row_status_and_ended_us(&mut tx, rec_id).await,
        (status_before, ended_before),
        "to_stopping changed the row"
    );
    assert!(
        !to_processing(
            &mut tx,
            rec_id,
            ProcessingInput {
                size_bytes: 2048,
                duration_seconds: Some(12),
                reason_if_unset: RecordingEndReason::EgressInterrupted,
            },
        )
        .await
        .unwrap(),
        "to_processing revived a row that failed more than 23 hours ago"
    );
    assert_eq!(
        row_status_and_ended_us(&mut tx, rec_id).await,
        (status_before, ended_before),
        "to_processing changed the row"
    );
    assert!(
        !to_failed(
            &mut tx,
            rec_id,
            RecordingEndReason::ProcessingFailed,
            ReasonRule::Override,
        )
        .await
        .unwrap(),
        "to_failed rewrote a failed row"
    );
    assert_eq!(
        row_status_and_ended_us(&mut tx, rec_id).await,
        (status_before, ended_before),
        "to_failed changed the row"
    );
    assert!(
        !to_ready(&mut tx, rec_id, Uuid::now_v7(), 2048, 0)
            .await
            .unwrap(),
        "to_ready moved a failed row to ready"
    );
    assert_eq!(
        row_status_and_ended_us(&mut tx, rec_id).await,
        (status_before, ended_before),
        "to_ready changed the row"
    );
    tx.commit().await.unwrap();
    let mut conn = db.pool.acquire().await.unwrap();
    assert_eq!(
        row_status_and_ended_us(&mut conn, rec_id).await,
        (status_before, ended_before),
        "a refused transition changed the row"
    );
    drop(conn);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );

    db.finish().await;
}
