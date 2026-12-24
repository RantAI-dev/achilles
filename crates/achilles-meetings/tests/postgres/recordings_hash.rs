//! PostgreSQL tests for the recording hash worker, the `RecordingBlobStore` port,
//! retry backoff, wake handling, and wrong-store answers.

use std::collections::BTreeSet;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_meetings::recordings_for_test::{
    HashWorkerTimings, hash_once_with_timings, run_recording_hash_worker_with_timings,
};
use achilles_meetings::{
    HashOutcome, MAX_RECORDING_BYTES, RecordingEndReason, RecordingStatus, RecordingStoreError,
    VerifiedRecording, hash_once,
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_hash_support::{
    FakeRecordingBlobStore, VerifyBehavior, VerifyGate, assert_wake_received, make_deps,
    storage_key_of,
};
use crate::recordings_support::{
    add_roster_with_all_states, create_recording_in_status, recording_status_and_reason,
    setup_live_meeting,
};

#[tokio::test]
async fn happy_path_verifies_outside_db_inserts_blob_writes_events_once_and_wakes_outbox() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(&db.pool, rec_id).await;

    // Set a deterministic UTC `started_at` to verify the blob filename format.
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = '2026-11-11T08:30:45.123Z'::timestamptz WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // Clear prior outbox events from setup/to_processing so we count only the hash finish writes.
    sqlx::query("DELETE FROM outbox_events WHERE payload->>'recordingId' = $1")
        .bind(rec_id.hyphenated().to_string())
        .execute(&db.pool)
        .await
        .unwrap();

    // Use a 1-connection pool to prove no DB connection is held during `verify`.
    let opts = PgConnectOptions::from_str(&std::env::var("TEST_DATABASE_URL").unwrap())
        .unwrap()
        .database(db.db_name());
    let single_pool = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
        .unwrap();

    let store = FakeRecordingBlobStore::new();
    store.set_conn_check_pools(single_pool.clone());
    let deps = make_deps(single_pool.clone(), store.clone());

    let outbox_wake = deps.outbox_wake.clone().unwrap();
    let outcome = hash_once(&deps).await.unwrap();
    assert_eq!(outcome, HashOutcome::Ready);
    assert_wake_received(&outbox_wake, true, "ready commit").await;

    let verify_calls = store.verify_calls();
    assert_eq!(verify_calls, vec![(key.clone(), MAX_RECORDING_BYTES)]);
    let insert_calls = store.insert_calls();
    assert_eq!(insert_calls.len(), 1);
    assert_eq!(insert_calls[0].org_id, fix.org_id);
    assert_eq!(insert_calls[0].storage_key, key);
    assert_eq!(insert_calls[0].filename, "recording-2026-11-11-0830.mp4");
    assert_eq!(insert_calls[0].size_bytes, 8192);
    assert_eq!(insert_calls[0].sha256, [0xAB; 32]);

    let row = sqlx::query(
        "SELECT status, blob_id, size_bytes, processing_attempts, processing_lease_until, processing_next_at \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<String, _>("status").unwrap(), "ready");
    let blob_id: Uuid = row.try_get("blob_id").unwrap();
    assert_eq!(row.try_get::<i64, _>("size_bytes").unwrap(), 8192);
    assert_eq!(row.try_get::<i32, _>("processing_attempts").unwrap(), 1);
    assert!(
        row.try_get::<Option<String>, _>("processing_lease_until")
            .unwrap()
            .is_none()
    );
    assert!(
        row.try_get::<Option<String>, _>("processing_next_at")
            .unwrap()
            .is_none()
    );

    let blob_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1 AND storage_key = $2")
            .bind(blob_id)
            .bind(&key)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(blob_count, 1);

    // Exactly one `meeting.recording_ready` and one `meeting.recording_changed` per non-rejected participant.
    let changed_targets: Vec<Uuid> = sqlx::query_scalar(
        "SELECT target_user_id \
         FROM outbox_events \
         WHERE event_type = 'meeting.recording_changed' AND payload->>'recordingId' = $1",
    )
    .bind(rec_id.hyphenated().to_string())
    .fetch_all(&db.pool)
    .await
    .unwrap();
    let expected_users: BTreeSet<Uuid> =
        [fix.host_id, roster.admitted, roster.pending, roster.waiting]
            .into_iter()
            .collect();
    assert_eq!(changed_targets.len(), expected_users.len());
    assert_eq!(
        changed_targets.into_iter().collect::<BTreeSet<_>>(),
        expected_users
    );

    let ready_count: i64 = sqlx::query_scalar(
        "SELECT count(*) \
         FROM outbox_events \
         WHERE event_type = 'meeting.recording_ready' AND payload->>'recordingId' = $1",
    )
    .bind(rec_id.hyphenated().to_string())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(ready_count, 1);

    single_pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn store_missing_and_invalid_empty_and_too_large_fail_immediately() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for (label, err) in [
        ("missing", RecordingStoreError::Missing),
        ("empty", RecordingStoreError::Invalid("empty".to_owned())),
        (
            "too_large",
            RecordingStoreError::Invalid("too large".to_owned()),
        ),
    ] {
        let rec_id = create_recording_in_status(
            &db.pool,
            fix.org_id,
            fix.meeting_id,
            fix.session_number,
            &fix.room_name,
            Some(fix.host_id),
            RecordingStatus::Processing,
        )
        .await;
        let key = storage_key_of(&db.pool, rec_id).await;
        let store = FakeRecordingBlobStore::new();
        store.push_verify(&key, VerifyBehavior::Immediate(Err(err)));
        let deps = make_deps(db.pool.clone(), store.clone());
        let outbox_wake = deps.outbox_wake.clone().unwrap();

        assert_eq!(
            hash_once(&deps).await.unwrap(),
            HashOutcome::Failed,
            "{label}"
        );
        assert_wake_received(&outbox_wake, true, label).await;
        assert_eq!(
            recording_status_and_reason(&db.pool, rec_id).await,
            (
                RecordingStatus::Failed,
                Some(RecordingEndReason::ProcessingFailed)
            ),
            "{label}"
        );
        assert!(store.insert_calls().is_empty(), "{label}");
        assert!(store.delete_calls().is_empty(), "{label}");
    }

    db.finish().await;
}

#[tokio::test]
async fn retry_backoff_delays_30s_2m_8m_30m_and_fifth_failure() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(&db.pool, rec_id).await;

    let store = FakeRecordingBlobStore::new();
    for _ in 0..5 {
        store.push_verify(
            &key,
            VerifyBehavior::Immediate(Err(RecordingStoreError::Unavailable("s3 503".to_owned()))),
        );
    }
    let deps = make_deps(db.pool.clone(), store.clone());
    let outbox_wake = deps.outbox_wake.clone().unwrap();

    let expected_secs = [30.0_f64, 120.0, 480.0, 1800.0];
    for (idx, expected_delay_s) in expected_secs.iter().enumerate() {
        let attempt_num = i32::try_from(idx + 1).unwrap();
        assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Retried);
        assert_wake_received(&outbox_wake, false, "retry does not wake outbox").await;

        let row = sqlx::query(
            "SELECT status, processing_attempts, processing_lease_until, \
                    extract(epoch FROM (processing_next_at - updated_at))::double precision AS delay_secs \
             FROM meeting_recordings WHERE id = $1",
        )
        .bind(rec_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();

        assert_eq!(row.try_get::<String, _>("status").unwrap(), "processing");
        assert_eq!(
            row.try_get::<i32, _>("processing_attempts").unwrap(),
            attempt_num
        );
        assert!(
            row.try_get::<Option<String>, _>("processing_lease_until")
                .unwrap()
                .is_none()
        );
        let delay_secs: f64 = row.try_get("delay_secs").unwrap();
        assert!(
            (delay_secs - expected_delay_s).abs() < 0.01,
            "attempt {attempt_num}: expected delay {expected_delay_s}s, got {delay_secs}s"
        );

        // Not yet due before moving `processing_next_at` back to `now()`.
        assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Idle);

        sqlx::query("UPDATE meeting_recordings SET processing_next_at = now() WHERE id = $1")
            .bind(rec_id)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    // Fifth failure transitions to `failed` with `processing_failed`.
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Failed);
    assert_wake_received(&outbox_wake, true, "fifth failure").await;
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::ProcessingFailed)
        )
    );
    let attempts: i32 =
        sqlx::query_scalar("SELECT processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(attempts, 5);

    db.finish().await;
}

#[tokio::test]
async fn read_timeout_counts_as_retry_using_injectable_timings() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(&db.pool, rec_id).await;

    let store = FakeRecordingBlobStore::new();
    let entered = Arc::new(Notify::new());
    store.push_verify(
        &key,
        VerifyBehavior::HangForever {
            entered: entered.clone(),
        },
    );
    let deps = make_deps(db.pool.clone(), store.clone());
    let timings = HashWorkerTimings {
        read_timeout: Duration::from_millis(25),
        ..HashWorkerTimings::DEFAULT
    };

    assert_eq!(
        hash_once_with_timings(&deps, timings).await.unwrap(),
        HashOutcome::Retried
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Processing
    );

    let row = sqlx::query(
        "SELECT processing_attempts, \
                processing_lease_until IS NULL AS lease_is_null, \
                processing_next_at > now() AS next_in_future \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<i32, _>("processing_attempts").unwrap(), 1);
    assert!(row.try_get::<bool, _>("lease_is_null").unwrap());
    assert!(row.try_get::<bool, _>("next_in_future").unwrap());

    db.finish().await;
}

#[tokio::test]
async fn blob_insert_failure_rolls_back_and_counts_as_retry() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(&db.pool, rec_id).await;

    sqlx::query("DELETE FROM outbox_events WHERE payload->>'recordingId' = $1")
        .bind(rec_id.hyphenated().to_string())
        .execute(&db.pool)
        .await
        .unwrap();

    let store = FakeRecordingBlobStore::new();
    store.state.lock().unwrap().write_before_insert_fail = true;
    store.push_insert_result(
        &key,
        Err(RecordingStoreError::Unavailable("tx failed".to_owned())),
    );
    let deps = make_deps(db.pool.clone(), store.clone());
    let outbox_wake = deps.outbox_wake.clone().unwrap();

    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Retried);
    assert_wake_received(&outbox_wake, false, "insert failure retry").await;

    // Partial blob write was rolled back completely.
    let blob_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
        .bind(&key)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(blob_count, 0);

    let outbox_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE payload->>'recordingId' = $1")
            .bind(rec_id.hyphenated().to_string())
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(outbox_count, 0);

    let row = sqlx::query(
        "SELECT status, blob_id, processing_attempts, processing_lease_until \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<String, _>("status").unwrap(), "processing");
    assert!(row.try_get::<Option<Uuid>, _>("blob_id").unwrap().is_none());
    assert_eq!(row.try_get::<i32, _>("processing_attempts").unwrap(), 1);
    assert!(
        row.try_get::<Option<String>, _>("processing_lease_until")
            .unwrap()
            .is_none()
    );

    db.finish().await;
}

#[tokio::test]
async fn wake_during_read_is_not_lost_and_failing_store_does_not_spin() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let r1 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let k1 = storage_key_of(&db.pool, r1).await;

    let store = FakeRecordingBlobStore::new();
    let gate = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    store.push_verify(
        &k1,
        VerifyBehavior::Gated {
            gate: gate.clone(),
            result: Err(RecordingStoreError::Unavailable("transient".to_owned())),
        },
    );

    let deps = make_deps(db.pool.clone(), store.clone());
    let wake = deps.wake.clone();
    let (tx_shut, rx_shut) = watch::channel(false);
    // Long 60s poll interval: if wake were lost, this test would time out; if it spun, k1 would be read >1 time.
    let timings = HashWorkerTimings {
        poll_interval: Duration::from_secs(60),
        ..HashWorkerTimings::DEFAULT
    };
    let worker = tokio::spawn(run_recording_hash_worker_with_timings(
        deps, timings, rx_shut,
    ));

    tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // Insert r2 and notify `wake` WHILE r1 is being read.
    let r2 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let k2 = storage_key_of(&db.pool, r2).await;
    let gate2 = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    store.push_verify(
        &k2,
        VerifyBehavior::Gated {
            gate: gate2.clone(),
            result: Ok(FakeRecordingBlobStore::default_verified()),
        },
    );
    wake.notify_one();

    // Release r1 (which fails with Unavailable -> normally waits 60s, EXCEPT wake permit arrived during read).
    gate.release.notify_one();
    tokio::time::timeout(Duration::from_secs(10), gate2.entered.notified())
        .await
        .expect("wake during the first read was lost: second recording not read within 10 seconds");

    // Verify r1 was attempted only once (did not spin) and r2 was picked up immediately via saved wake permit.
    assert_eq!(
        store.verify_calls(),
        vec![(k1, MAX_RECORDING_BYTES), (k2, MAX_RECORDING_BYTES),]
    );

    gate2.release.notify_one();
    for _ in 0..500 {
        if recording_status_and_reason(&db.pool, r2).await.0 == RecordingStatus::Ready {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, r2).await.0,
        RecordingStatus::Ready
    );

    tx_shut.send(true).unwrap();
    worker.await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn worker_processes_next_due_row_immediately_after_success() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let r1 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let r2 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    let (tx_shut, rx_shut) = watch::channel(false);
    let timings = HashWorkerTimings {
        poll_interval: Duration::from_secs(60),
        ..HashWorkerTimings::DEFAULT
    };
    let worker = tokio::spawn(run_recording_hash_worker_with_timings(
        deps, timings, rx_shut,
    ));

    // Both rows must finish immediately without any wake or waiting 60s.
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let s1 = recording_status_and_reason(&db.pool, r1).await.0;
            let s2 = recording_status_and_reason(&db.pool, r2).await.0;
            if s1 == RecordingStatus::Ready && s2 == RecordingStatus::Ready {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both due rows should finish immediately");

    tx_shut.send(true).unwrap();
    worker.await.unwrap();
    db.finish().await;
}

enum WrongStoreCase {
    VerifySize(i64),
    InsertError(RecordingStoreError),
}

async fn run_wrong_store_answer_fails_at_once(pool: &PgPool, label: &str, case: WrongStoreCase) {
    let fix = setup_live_meeting(pool, false).await;
    let r1 = create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let r2 = create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings SET processing_next_at = now() - interval '10 seconds' WHERE id = $1",
    )
    .bind(r1)
    .execute(pool)
    .await
    .unwrap();
    let k1 = storage_key_of(pool, r1).await;

    let store = FakeRecordingBlobStore::new();
    match case {
        WrongStoreCase::VerifySize(size_bytes) => {
            store.push_verify(
                &k1,
                VerifyBehavior::Immediate(Ok(VerifiedRecording {
                    size_bytes,
                    sha256: [0xAB; 32],
                    file_type: achilles_meetings::RecordingFileType::Mp4,
                })),
            );
        }
        WrongStoreCase::InsertError(err) => {
            store.state.lock().unwrap().write_before_insert_fail = true;
            store.push_insert_result(&k1, Err(err));
        }
    }
    let deps = make_deps(pool.clone(), store.clone());
    let outbox_wake = deps.outbox_wake.clone().unwrap();

    let outcome = hash_once(&deps).await.expect(label);
    assert_eq!(outcome, HashOutcome::Failed, "{label}");
    assert_wake_received(&outbox_wake, true, label).await;

    let row = sqlx::query(
        "SELECT status, end_reason, blob_id, processing_lease_until IS NULL AS lease_is_null, \
                processing_next_at IS NULL AS next_is_null \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(r1)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        row.try_get::<String, _>("status").unwrap(),
        "failed",
        "{label}"
    );
    assert_eq!(
        row.try_get::<Option<String>, _>("end_reason")
            .unwrap()
            .as_deref(),
        Some("processing_failed"),
        "{label}"
    );
    assert!(
        row.try_get::<Option<Uuid>, _>("blob_id").unwrap().is_none(),
        "{label}"
    );
    assert!(row.try_get::<bool, _>("lease_is_null").unwrap(), "{label}");
    assert!(row.try_get::<bool, _>("next_is_null").unwrap(), "{label}");

    let blob_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
        .bind(&k1)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(blob_count, 0, "{label}");

    // The next due recording is not blocked by a stale lease and finishes on the next run.
    assert_eq!(
        hash_once(&deps).await.unwrap(),
        HashOutcome::Ready,
        "{label}"
    );
    assert_eq!(
        recording_status_and_reason(pool, r2).await.0,
        RecordingStatus::Ready,
        "{label}"
    );

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn wrong_store_answers_fail_at_once_clear_lease_and_do_not_block_next_recording() {
    let db = TestDb::new().await;
    let max_plus_one = i64::try_from(MAX_RECORDING_BYTES).unwrap() + 1;
    run_wrong_store_answer_fails_at_once(&db.pool, "verify size 0", WrongStoreCase::VerifySize(0))
        .await;
    run_wrong_store_answer_fails_at_once(
        &db.pool,
        "verify size MAX+1",
        WrongStoreCase::VerifySize(max_plus_one),
    )
    .await;
    run_wrong_store_answer_fails_at_once(
        &db.pool,
        "insert Missing",
        WrongStoreCase::InsertError(RecordingStoreError::Missing),
    )
    .await;
    run_wrong_store_answer_fails_at_once(
        &db.pool,
        "insert Invalid",
        WrongStoreCase::InsertError(RecordingStoreError::Invalid("bad blob".to_owned())),
    )
    .await;
    db.finish().await;
}
