//! PostgreSQL tests for recording hash worker leases: claim fencing, lost attempts,
//! shutdown give-back, and the claim's advisory lock.

use std::sync::Arc;
use std::time::Duration;

use achilles_meetings::recordings_for_test::{HashWorkerTimings, hash_once_with_timings};
use achilles_meetings::{
    HashOutcome, MAX_RECORDING_BYTES, RecordingEndReason, RecordingStatus, RecordingStoreError,
    VerifiedRecording, hash_once, run_recording_hash_worker,
};
use sqlx::{PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_hash_support::{
    FakeRecordingBlobStore, VerifyBehavior, VerifyGate, assert_wake_received, make_deps,
    storage_key_of, wait_for_blocked_lock_on_current_db,
};
use crate::recordings_support::{
    create_recording_in_status, insert_ready_blob, recording_status_and_reason, setup_live_meeting,
};

/// Waits for a hash worker to finish. A worker that never returns fails the test instead of
/// hanging the run, with the same 10 s limit as the gated waits above.
async fn finish_hash_worker(worker: tokio::task::JoinHandle<HashOutcome>) -> HashOutcome {
    tokio::time::timeout(Duration::from_secs(10), worker)
        .await
        .expect("timed out waiting for the hash worker to finish")
        .unwrap()
}

async fn run_two_workers_one_file_at_a_time_race(pool: &PgPool) {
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
    let k1 = storage_key_of(pool, r1).await;
    let k2 = storage_key_of(pool, r2).await;

    // Make r1 strictly older so it is always claimed first.
    sqlx::query(
        "UPDATE meeting_recordings SET processing_next_at = now() - interval '10 seconds' WHERE id = $1",
    )
    .bind(r1)
    .execute(pool)
    .await
    .unwrap();

    // Also add an unrelated `ready` row with a future lease_until (defensive check: only `processing` rows count).
    let r_ready = create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings SET processing_lease_until = now() + interval '1 hour' WHERE id = $1",
    )
    .bind(r_ready)
    .execute(pool)
    .await
    .unwrap();

    let store = FakeRecordingBlobStore::new();
    let gate = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    store.push_verify(
        &k1,
        VerifyBehavior::Gated {
            gate: gate.clone(),
            result: Ok(FakeRecordingBlobStore::default_verified()),
        },
    );

    let deps1 = make_deps(pool.clone(), store.clone());
    let deps2 = make_deps(pool.clone(), store.clone());

    let w1 = tokio::spawn(async move { hash_once(&deps1).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // While worker 1 holds the lease on r1, worker 2 must claim nothing (`Idle`) and not read r2.
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), hash_once(&deps2))
            .await
            .expect("timed out waiting for the hash worker to finish")
            .unwrap(),
        HashOutcome::Idle
    );
    assert_eq!(store.max_concurrent_verifies(), 1);
    assert_eq!(
        store.verify_calls(),
        vec![(k1.clone(), MAX_RECORDING_BYTES)]
    );

    gate.release.notify_one();
    assert_eq!(finish_hash_worker(w1).await, HashOutcome::Ready);

    // Now worker 2 claims and processes r2.
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), hash_once(&deps2))
            .await
            .expect("timed out waiting for the hash worker to finish")
            .unwrap(),
        HashOutcome::Ready
    );
    assert_eq!(store.max_concurrent_verifies(), 1);
    assert_eq!(
        store.verify_calls(),
        vec![(k1, MAX_RECORDING_BYTES), (k2, MAX_RECORDING_BYTES),]
    );
    assert_eq!(
        recording_status_and_reason(pool, r1).await.0,
        RecordingStatus::Ready
    );
    assert_eq!(
        recording_status_and_reason(pool, r2).await.0,
        RecordingStatus::Ready
    );

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn two_workers_process_one_file_at_a_time() {
    let db = TestDb::new().await;
    run_two_workers_one_file_at_a_time_race(&db.pool).await;
    db.finish().await;
}
#[tokio::test]
async fn fifth_attempt_crashed_with_past_lease_marks_failed_without_reading() {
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

    sqlx::query(
        "UPDATE meeting_recordings \
         SET processing_attempts = 5, \
             processing_lease_until = now() - interval '1 minute', \
             processing_next_at = now() - interval '1 minute' \
         WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    let outbox_wake = deps.outbox_wake.clone().unwrap();

    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), hash_once(&deps))
            .await
            .expect("timed out waiting for the hash worker to finish")
            .unwrap(),
        HashOutcome::Failed
    );
    assert_wake_received(&outbox_wake, true, "crashed fifth attempt").await;
    assert!(store.verify_calls().is_empty());
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::ProcessingFailed)
        )
    );

    db.finish().await;
}
async fn run_lease_lost_race(
    pool: &PgPool,
    late_result: Result<VerifiedRecording, RecordingStoreError>,
    finish_second_worker_first: bool,
) {
    let fix = setup_live_meeting(pool, false).await;
    let rec_id = create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(pool, rec_id).await;

    let store = FakeRecordingBlobStore::new();
    let gate1 = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    store.push_verify(
        &key,
        VerifyBehavior::Gated {
            gate: gate1.clone(),
            result: late_result,
        },
    );

    let gate2 = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    if !finish_second_worker_first {
        store.push_verify(
            &key,
            VerifyBehavior::Gated {
                gate: gate2.clone(),
                result: Ok(FakeRecordingBlobStore::default_verified()),
            },
        );
    }

    let deps1 = make_deps(pool.clone(), store.clone());
    let w1 = tokio::spawn(async move { hash_once(&deps1).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(10), gate1.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // Simulate worker 1 crashing/stalling past its lease.
    sqlx::query(
        "UPDATE meeting_recordings SET processing_lease_until = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(rec_id)
    .execute(pool)
    .await
    .unwrap();

    let deps2 = make_deps(pool.clone(), store.clone());
    let mut w2 = Some(tokio::spawn(
        async move { hash_once(&deps2).await.unwrap() },
    ));
    if finish_second_worker_first {
        assert_eq!(
            finish_hash_worker(w2.take().unwrap()).await,
            HashOutcome::Ready
        );
    } else {
        tokio::time::timeout(Duration::from_secs(10), gate2.entered.notified())
            .await
            .expect("timed out waiting for the gated store call to start");
    }

    // Worker 1 wakes up late after losing its lease: must change nothing and delete nothing.
    let inserts_before = store.insert_calls().len();
    gate1.release.notify_one();
    assert_eq!(finish_hash_worker(w1).await, HashOutcome::LeaseLost);
    assert_eq!(store.insert_calls().len(), inserts_before);
    assert!(store.delete_calls().is_empty());

    if finish_second_worker_first {
        assert_eq!(
            recording_status_and_reason(pool, rec_id).await.0,
            RecordingStatus::Ready
        );
    } else {
        // Worker 2's in-flight attempt 2 is completely intact and finishes cleanly.
        let attempts: i32 =
            sqlx::query_scalar("SELECT processing_attempts FROM meeting_recordings WHERE id = $1")
                .bind(rec_id)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(attempts, 2);
        assert_eq!(
            recording_status_and_reason(pool, rec_id).await.0,
            RecordingStatus::Processing
        );
        gate2.release.notify_one();
        assert_eq!(
            finish_hash_worker(w2.take().unwrap()).await,
            HashOutcome::Ready
        );
    }

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn plan_6_lease_lost_late_worker_changes_nothing_and_deletes_nothing() {
    let db = TestDb::new().await;
    for finish_second_first in [true, false] {
        run_lease_lost_race(
            &db.pool,
            Ok(FakeRecordingBlobStore::default_verified()),
            finish_second_first,
        )
        .await;
        run_lease_lost_race(
            &db.pool,
            Err(RecordingStoreError::Missing),
            finish_second_first,
        )
        .await;
        run_lease_lost_race(
            &db.pool,
            Err(RecordingStoreError::Unavailable("late err".to_owned())),
            finish_second_first,
        )
        .await;
    }
    db.finish().await;
}
async fn run_shutdown_during_read_race(pool: &PgPool, lose_lease_first: bool) {
    let fix = setup_live_meeting(pool, false).await;
    let rec_id = create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(pool, rec_id).await;

    let store = FakeRecordingBlobStore::new();
    let entered = Arc::new(Notify::new());
    store.push_verify(
        &key,
        VerifyBehavior::HangForever {
            entered: entered.clone(),
        },
    );

    let deps = make_deps(pool.clone(), store.clone());
    let (tx_shut, rx_shut) = watch::channel(false);
    let worker = tokio::spawn(run_recording_hash_worker(deps, rx_shut));
    tokio::time::timeout(Duration::from_secs(10), entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    if lose_lease_first {
        sqlx::query(
            "UPDATE meeting_recordings SET processing_lease_until = now() - interval '1 minute' WHERE id = $1",
        )
        .bind(rec_id)
        .execute(pool)
        .await
        .unwrap();

        let store2 = FakeRecordingBlobStore::new();
        let gate2 = VerifyGate {
            entered: Arc::new(Notify::new()),
            release: Arc::new(Notify::new()),
        };
        store2.push_verify(
            &key,
            VerifyBehavior::Gated {
                gate: gate2.clone(),
                result: Ok(FakeRecordingBlobStore::default_verified()),
            },
        );
        let deps2 = make_deps(pool.clone(), store2);
        let w2 = tokio::spawn(async move { hash_once(&deps2).await.unwrap() });
        tokio::time::timeout(Duration::from_secs(10), gate2.entered.notified())
            .await
            .expect("timed out waiting for the gated store call to start");

        tx_shut.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(2), worker)
            .await
            .expect("worker must exit promptly on shutdown")
            .unwrap();

        // Worker 1 lost its lease, so attempt 2 stays untouched and worker 2 finishes it.
        let attempts: i32 =
            sqlx::query_scalar("SELECT processing_attempts FROM meeting_recordings WHERE id = $1")
                .bind(rec_id)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(attempts, 2);

        gate2.release.notify_one();
        assert_eq!(finish_hash_worker(w2).await, HashOutcome::Ready);
    } else {
        tx_shut.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(2), worker)
            .await
            .expect("worker must exit promptly on shutdown")
            .unwrap();

        let row = sqlx::query(
            "SELECT status, processing_attempts, processing_lease_until, \
                    processing_next_at <= now() AS due_now \
             FROM meeting_recordings WHERE id = $1",
        )
        .bind(rec_id)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(row.try_get::<String, _>("status").unwrap(), "processing");
        assert_eq!(row.try_get::<i32, _>("processing_attempts").unwrap(), 0);
        assert!(
            row.try_get::<Option<String>, _>("processing_lease_until")
                .unwrap()
                .is_none()
        );
        assert!(row.try_get::<bool, _>("due_now").unwrap());
    }

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn shutdown_during_read_returns_quickly_and_gives_attempt_back_fenced() {
    let db = TestDb::new().await;
    run_shutdown_during_read_race(&db.pool, false).await;
    run_shutdown_during_read_race(&db.pool, true).await;
    db.finish().await;
}
#[tokio::test]
async fn claim_waits_for_hash_advisory_lock_and_row_stays_unclaimed() {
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

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());

    // Hold the claim advisory lock in this test's own transaction. Without it, two servers
    // claim two different files at once because neither sees the other's uncommitted lease.
    let mut holder = db.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind("meeting_recordings_hash")
        .execute(&mut *holder)
        .await
        .unwrap();

    let worker_deps = deps.clone();
    let worker = tokio::spawn(async move { hash_once(&worker_deps).await.unwrap() });

    wait_for_blocked_lock_on_current_db(&db.pool, true).await;

    let row = sqlx::query(
        "SELECT status, processing_attempts, processing_lease_until IS NULL AS lease_is_null \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<String, _>("status").unwrap(), "processing");
    assert_eq!(row.try_get::<i32, _>("processing_attempts").unwrap(), 0);
    assert!(row.try_get::<bool, _>("lease_is_null").unwrap());
    assert!(store.verify_calls().is_empty());

    holder.rollback().await.unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(10), worker)
        .await
        .expect("timed out waiting for the hash worker to finish");
    assert_eq!(outcome.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Ready
    );

    db.finish().await;
}
enum LateAAction {
    Return(Result<VerifiedRecording, RecordingStoreError>),
    Shutdown,
}

async fn run_lease_expired_b_gives_back_then_a_returns(pool: &PgPool, action: LateAAction) {
    let fix = setup_live_meeting(pool, false).await;
    let rec_id = create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(pool, rec_id).await;

    let store_a = FakeRecordingBlobStore::new();
    let gate_a = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    let deps_a = make_deps(pool.clone(), store_a.clone());
    let (tx_shut_a, rx_shut_a) = watch::channel(false);

    let w_a = match action {
        LateAAction::Return(res) => {
            store_a.push_verify(
                &key,
                VerifyBehavior::Gated {
                    gate: gate_a.clone(),
                    result: res,
                },
            );
            let d = deps_a.clone();
            Some(tokio::spawn(async move { hash_once(&d).await.unwrap() }))
        }
        LateAAction::Shutdown => {
            let entered_a = gate_a.entered.clone();
            store_a.push_verify(&key, VerifyBehavior::HangForever { entered: entered_a });
            None
        }
    };
    let shut_worker_a = if w_a.is_none() {
        let d = deps_a.clone();
        Some(tokio::spawn(run_recording_hash_worker(d, rx_shut_a)))
    } else {
        None
    };

    tokio::time::timeout(Duration::from_secs(10), gate_a.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // A's lease runs out; B claims attempt 2 and shuts down, returning attempts to 1 and lease to NULL.
    sqlx::query(
        "UPDATE meeting_recordings SET processing_lease_until = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(rec_id)
    .execute(pool)
    .await
    .unwrap();

    let store_b = FakeRecordingBlobStore::new();
    let entered_b = Arc::new(Notify::new());
    store_b.push_verify(
        &key,
        VerifyBehavior::HangForever {
            entered: entered_b.clone(),
        },
    );
    let deps_b = make_deps(pool.clone(), store_b.clone());
    let (tx_shut_b, rx_shut_b) = watch::channel(false);
    let worker_b = tokio::spawn(run_recording_hash_worker(deps_b, rx_shut_b));
    tokio::time::timeout(Duration::from_secs(10), entered_b.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    let attempt_during_b: i32 =
        sqlx::query_scalar("SELECT processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(attempt_during_b, 2);

    tx_shut_b.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), worker_b)
        .await
        .expect("worker B must exit promptly on shutdown")
        .unwrap();

    let before = sqlx::query(
        "SELECT status, processing_attempts, processing_lease_until IS NULL AS lease_is_null, \
                (extract(epoch FROM processing_next_at) * 1000000)::bigint AS next_at_us \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(before.try_get::<String, _>("status").unwrap(), "processing");
    assert_eq!(before.try_get::<i32, _>("processing_attempts").unwrap(), 1);
    assert!(before.try_get::<bool, _>("lease_is_null").unwrap());
    let next_at_us_before: i64 = before.try_get("next_at_us").unwrap();

    // Now A returns (or shuts down) while `processing_attempts` is back to 1 and lease is NULL.
    if let Some(handle_a) = w_a {
        gate_a.release.notify_one();
        assert_eq!(finish_hash_worker(handle_a).await, HashOutcome::LeaseLost);
    } else if let Some(handle_a) = shut_worker_a {
        tx_shut_a.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(2), handle_a)
            .await
            .expect("worker A must exit promptly on shutdown")
            .unwrap();
    }

    let after = sqlx::query(
        "SELECT status, processing_attempts, processing_lease_until IS NULL AS lease_is_null, \
                (extract(epoch FROM processing_next_at) * 1000000)::bigint AS next_at_us, \
                blob_id \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(after.try_get::<String, _>("status").unwrap(), "processing");
    assert_eq!(after.try_get::<i32, _>("processing_attempts").unwrap(), 1);
    assert!(after.try_get::<bool, _>("lease_is_null").unwrap());
    assert_eq!(
        after.try_get::<i64, _>("next_at_us").unwrap(),
        next_at_us_before
    );
    assert!(
        after
            .try_get::<Option<Uuid>, _>("blob_id")
            .unwrap()
            .is_none()
    );

    let blob_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
        .bind(&key)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(blob_count, 0);
    assert!(store_a.insert_calls().is_empty());
    assert!(store_a.delete_calls().is_empty());

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM meeting_recording_orphan_keys WHERE storage_key = $1")
        .bind(&key)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn lease_fence_rejects_worker_a_after_b_claims_and_gives_back_attempt() {
    let db = TestDb::new().await;
    run_lease_expired_b_gives_back_then_a_returns(
        &db.pool,
        LateAAction::Return(Ok(FakeRecordingBlobStore::default_verified())),
    )
    .await;
    run_lease_expired_b_gives_back_then_a_returns(
        &db.pool,
        LateAAction::Return(Err(RecordingStoreError::Missing)),
    )
    .await;
    run_lease_expired_b_gives_back_then_a_returns(
        &db.pool,
        LateAAction::Return(Err(RecordingStoreError::Unavailable("late err".to_owned()))),
    )
    .await;
    run_lease_expired_b_gives_back_then_a_returns(&db.pool, LateAAction::Shutdown).await;
    db.finish().await;
}

#[tokio::test]
async fn expired_lease_not_claimed_by_anyone_else_can_still_finish() {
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
    let gate = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    store.push_verify(
        &key,
        VerifyBehavior::Gated {
            gate: gate.clone(),
            result: Ok(FakeRecordingBlobStore::default_verified()),
        },
    );
    let deps = make_deps(db.pool.clone(), store.clone());
    let timings = HashWorkerTimings {
        lease_duration: Duration::from_millis(1),
        ..HashWorkerTimings::DEFAULT
    };
    let worker = tokio::spawn(async move { hash_once_with_timings(&deps, timings).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // Wait for Postgres `now()` to pass the 1 ms lease without modifying the row.
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let expired: bool = sqlx::query_scalar(
                "SELECT processing_lease_until <= now() FROM meeting_recordings WHERE id = $1",
            )
            .bind(rec_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
            if expired {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("1ms lease must expire quickly");

    // No other worker claimed the row: the attempt is still the first one.
    let attempts: i32 =
        sqlx::query_scalar("SELECT processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(attempts, 1);

    gate.release.notify_one();
    let outcome = tokio::time::timeout(Duration::from_secs(10), worker)
        .await
        .expect("timed out waiting for the hash worker to finish after the gate released");
    assert_eq!(outcome.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Ready
    );

    db.finish().await;
}

/// Moves a `processing` row to `status` and keeps its lease and attempt, so the status check is the
/// only guard left. The CHECK constraints fix `ended_at`, `end_reason` and `blob_id` per status.
async fn set_status_keeping_lease(
    pool: &PgPool,
    org_id: Uuid,
    recording_id: Uuid,
    status: RecordingStatus,
) {
    let (sql, blob_id) = match status {
        RecordingStatus::Starting => (
            "UPDATE meeting_recordings SET status = 'starting', ended_at = NULL, end_reason = NULL \
             WHERE id = $1",
            None,
        ),
        RecordingStatus::Recording => (
            "UPDATE meeting_recordings SET status = 'recording', ended_at = NULL, end_reason = NULL \
             WHERE id = $1",
            None,
        ),
        RecordingStatus::Stopping => (
            "UPDATE meeting_recordings \
             SET status = 'stopping', ended_at = NULL, end_reason = 'host_stopped' WHERE id = $1",
            None,
        ),
        RecordingStatus::Failed => (
            "UPDATE meeting_recordings SET status = 'failed' WHERE id = $1",
            None,
        ),
        RecordingStatus::Ready => (
            "UPDATE meeting_recordings SET status = 'ready', blob_id = $2 WHERE id = $1",
            Some(insert_ready_blob(pool, org_id).await),
        ),
        RecordingStatus::Processing => panic!("the row is already processing"),
        RecordingStatus::Composing => panic!("an egress row is never composing"),
    };
    let mut query = sqlx::query(sql).bind(recording_id);
    if let Some(blob_id) = blob_id {
        query = query.bind(blob_id);
    }
    query.execute(pool).await.unwrap();
}

/// A worker that claimed a `processing` row registers no blob for it once the row has moved to any
/// other state: the registration is refused, the outcome is a lost lease, and nothing is inserted.
#[tokio::test]
async fn egress_blob_registers_only_for_a_processing_row() {
    for other in [
        RecordingStatus::Starting,
        RecordingStatus::Recording,
        RecordingStatus::Stopping,
        RecordingStatus::Failed,
        RecordingStatus::Ready,
    ] {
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
        let gate = VerifyGate {
            entered: Arc::new(Notify::new()),
            release: Arc::new(Notify::new()),
        };
        store.push_verify(
            &key,
            VerifyBehavior::Gated {
                gate: gate.clone(),
                result: Ok(FakeRecordingBlobStore::default_verified()),
            },
        );
        let deps = make_deps(db.pool.clone(), store.clone());
        let worker = tokio::spawn(async move { hash_once(&deps).await.unwrap() });
        tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
            .await
            .expect("timed out waiting for the gated store call to start");

        set_status_keeping_lease(&db.pool, fix.org_id, rec_id, other).await;

        gate.release.notify_one();
        let outcome = tokio::time::timeout(Duration::from_secs(10), worker)
            .await
            .expect("timed out waiting for the hash worker to finish after the gate released");
        assert_eq!(outcome.unwrap(), HashOutcome::LeaseLost, "{other:?}");
        assert!(
            store.insert_calls().is_empty(),
            "a blob registration was attempted for a {other:?} row"
        );
        let blobs_for_key: i64 =
            sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
                .bind(&key)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(blobs_for_key, 0, "{other:?}");
        assert_eq!(
            recording_status_and_reason(&db.pool, rec_id).await.0,
            other,
            "{other:?}"
        );

        db.finish().await;
    }
}

/// `hash_once` claims nothing when the only due row is not `processing`: a `failed` or `ready`
/// row whose `processing_next_at` is due stays untouched, and the store is never called.
#[tokio::test]
async fn hash_once_does_not_claim_a_due_row_that_is_not_processing() {
    for status in [RecordingStatus::Failed, RecordingStatus::Ready] {
        let db = TestDb::new().await;
        let fix = setup_live_meeting(&db.pool, false).await;
        let rec_id = create_recording_in_status(
            &db.pool,
            fix.org_id,
            fix.meeting_id,
            fix.session_number,
            &fix.room_name,
            Some(fix.host_id),
            status,
        )
        .await;
        // Due, but not `processing`. The claim query filters on status and the locked row is
        // checked again, so this fails only when both checks are gone.
        sqlx::query(
            "UPDATE meeting_recordings SET processing_next_at = now() - interval '1 minute' \
             WHERE id = $1",
        )
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

        let store = FakeRecordingBlobStore::new();
        let deps = make_deps(db.pool.clone(), store.clone());
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(10), hash_once(&deps))
                .await
                .expect("timed out waiting for the hash worker to finish")
                .unwrap(),
            HashOutcome::Idle,
            "{status:?}"
        );
        assert!(
            store.verify_calls().is_empty(),
            "the store was read for a {status:?} row"
        );
        assert!(
            store.insert_calls().is_empty(),
            "a blob was registered for a {status:?} row"
        );
        let row = sqlx::query(
            "SELECT status, processing_attempts, processing_lease_until IS NULL AS lease_unset \
             FROM meeting_recordings WHERE id = $1",
        )
        .bind(rec_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        let status_raw: String = row.try_get("status").unwrap();
        assert_eq!(status_raw, status.as_str(), "{status:?}");
        assert_eq!(
            row.try_get::<i32, _>("processing_attempts").unwrap(),
            0,
            "{status:?}"
        );
        assert!(row.try_get::<bool, _>("lease_unset").unwrap(), "{status:?}");

        db.finish().await;
    }
}
