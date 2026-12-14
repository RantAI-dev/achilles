//! PostgreSQL tests for the recording hash worker, `RecordingBlobStore` port, lease fencing,
//! delete races, retry backoff, shutdown give-back, and orphan key cleanup.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_meetings::recordings_for_test::{
    HashWorkerTimings, drain_orphan_recording_keys_with, hash_once_with_timings,
    run_recording_hash_worker_with_timings,
};
use achilles_meetings::{
    BoxFuture, HashOutcome, MAX_RECORDING_BYTES, NewRecordingBlob, RecordingBlobStore,
    RecordingEndReason, RecordingHashDeps, RecordingStatus, RecordingStoreError, VerifiedRecording,
    drain_orphan_recording_keys, hash_once, run_recording_hash_worker,
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::{
    add_roster_with_all_states, create_recording_in_status, insert_ready_blob,
    recording_status_and_reason, setup_live_meeting,
};
use crate::support::insert_member;

#[derive(Clone)]
struct VerifyGate {
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

enum VerifyBehavior {
    Immediate(Result<VerifiedRecording, RecordingStoreError>),
    Gated {
        gate: VerifyGate,
        result: Result<VerifiedRecording, RecordingStoreError>,
    },
    HangForever {
        entered: Arc<Notify>,
    },
}

enum DeleteBehavior {
    Result(Result<(), RecordingStoreError>),
    HangForever { entered: Arc<Notify> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RecordedBlobInsert {
    org_id: Uuid,
    storage_key: String,
    filename: String,
    size_bytes: i64,
    sha256: [u8; 32],
}

#[derive(Default)]
struct FakeStoreState {
    verify_scripts: HashMap<String, VecDeque<VerifyBehavior>>,
    insert_scripts: HashMap<String, VecDeque<Result<(), RecordingStoreError>>>,
    delete_scripts: HashMap<String, VecDeque<DeleteBehavior>>,
    verify_calls: Vec<(String, u64)>,
    insert_calls: Vec<RecordedBlobInsert>,
    delete_calls: Vec<String>,
    write_before_insert_fail: bool,
}

#[derive(Default)]
struct FakeRecordingBlobStore {
    state: Mutex<FakeStoreState>,
    in_flight_verifies: AtomicUsize,
    max_in_flight_verifies: AtomicUsize,
    verify_conn_check_pool: Mutex<Option<PgPool>>,
    delete_conn_check_pool: Mutex<Option<PgPool>>,
}

impl FakeRecordingBlobStore {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn default_verified() -> VerifiedRecording {
        VerifiedRecording {
            size_bytes: 8192,
            sha256: [0xAB; 32],
        }
    }

    fn push_verify(&self, key: &str, behavior: VerifyBehavior) {
        self.state
            .lock()
            .unwrap()
            .verify_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(behavior);
    }

    fn push_insert_result(&self, key: &str, res: Result<(), RecordingStoreError>) {
        self.state
            .lock()
            .unwrap()
            .insert_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(res);
    }

    fn push_delete_result(&self, key: &str, res: Result<(), RecordingStoreError>) {
        self.state
            .lock()
            .unwrap()
            .delete_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(DeleteBehavior::Result(res));
    }

    fn push_delete_hang(&self, key: &str, entered: Arc<Notify>) {
        self.state
            .lock()
            .unwrap()
            .delete_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(DeleteBehavior::HangForever { entered });
    }

    fn verify_calls(&self) -> Vec<(String, u64)> {
        self.state.lock().unwrap().verify_calls.clone()
    }

    fn insert_calls(&self) -> Vec<RecordedBlobInsert> {
        self.state.lock().unwrap().insert_calls.clone()
    }

    fn delete_calls(&self) -> Vec<String> {
        self.state.lock().unwrap().delete_calls.clone()
    }

    fn max_concurrent_verifies(&self) -> usize {
        self.max_in_flight_verifies.load(Ordering::SeqCst)
    }

    fn set_conn_check_pools(&self, pool: PgPool) {
        *self.verify_conn_check_pool.lock().unwrap() = Some(pool.clone());
        *self.delete_conn_check_pool.lock().unwrap() = Some(pool);
    }
}

struct InFlightGuard<'a>(&'a AtomicUsize);

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl RecordingBlobStore for FakeRecordingBlobStore {
    fn verify<'a>(
        &'a self,
        storage_key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedRecording, RecordingStoreError>> {
        Box::pin(async move {
            let cur = self.in_flight_verifies.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight_verifies.fetch_max(cur, Ordering::SeqCst);
            let _guard = InFlightGuard(&self.in_flight_verifies);

            let check_pool = self.verify_conn_check_pool.lock().unwrap().clone();
            if let Some(pool) = check_pool {
                // Acquiring on a 1-connection pool proves no connection is held during verify.
                let one: i32 = sqlx::query_scalar("SELECT 1")
                    .fetch_one(&pool)
                    .await
                    .expect("DB connection must be free during verify");
                assert_eq!(one, 1);
            }

            let step = {
                let mut st = self.state.lock().unwrap();
                st.verify_calls.push((storage_key.to_owned(), max_bytes));
                st.verify_scripts
                    .get_mut(storage_key)
                    .and_then(VecDeque::pop_front)
                    .unwrap_or_else(|| VerifyBehavior::Immediate(Ok(Self::default_verified())))
            };

            match step {
                VerifyBehavior::Immediate(res) => res,
                VerifyBehavior::Gated { gate, result } => {
                    gate.entered.notify_one();
                    gate.release.notified().await;
                    result
                }
                VerifyBehavior::HangForever { entered } => {
                    entered.notify_one();
                    std::future::pending().await
                }
            }
        })
    }

    fn insert_blob<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        blob: NewRecordingBlob<'a>,
    ) -> BoxFuture<'a, Result<Uuid, RecordingStoreError>> {
        Box::pin(async move {
            let (next_res, write_before_fail) = {
                let mut st = self.state.lock().unwrap();
                st.insert_calls.push(RecordedBlobInsert {
                    org_id: blob.org_id,
                    storage_key: blob.storage_key.to_owned(),
                    filename: blob.filename.to_owned(),
                    size_bytes: blob.verified.size_bytes,
                    sha256: blob.verified.sha256,
                });
                let next = st
                    .insert_scripts
                    .get_mut(blob.storage_key)
                    .and_then(VecDeque::pop_front)
                    .unwrap_or(Ok(()));
                (next, st.write_before_insert_fail)
            };

            let blob_id = Uuid::now_v7();
            if next_res.is_ok() || write_before_fail {
                sqlx::query(
                    "INSERT INTO blobs \
                         (id, org_id, sha256, size, content_type, filename, status, storage_key, expires_at, uploaded_at) \
                     VALUES ($1, $2, $3, $4, 'video/mp4', $5, 'ready', $6, now() + interval '1 day', now())",
                )
                .bind(blob_id)
                .bind(blob.org_id)
                .bind(blob.verified.sha256.as_slice())
                .bind(blob.verified.size_bytes)
                .bind(blob.filename)
                .bind(blob.storage_key)
                .execute(&mut *conn)
                .await
                .map_err(|err| RecordingStoreError::Unavailable(err.to_string()))?;
            }

            next_res.map(|()| blob_id)
        })
    }

    fn delete_object<'a>(
        &'a self,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move {
            let check_pool = self.delete_conn_check_pool.lock().unwrap().clone();
            if let Some(pool) = check_pool {
                let one: i32 = sqlx::query_scalar("SELECT 1")
                    .fetch_one(&pool)
                    .await
                    .expect("DB connection must be free during delete_object");
                assert_eq!(one, 1);
            }

            let step = {
                let mut st = self.state.lock().unwrap();
                st.delete_calls.push(storage_key.to_owned());
                st.delete_scripts
                    .get_mut(storage_key)
                    .and_then(VecDeque::pop_front)
                    .unwrap_or(DeleteBehavior::Result(Ok(())))
            };
            match step {
                DeleteBehavior::Result(res) => res,
                DeleteBehavior::HangForever { entered } => {
                    entered.notify_one();
                    std::future::pending().await
                }
            }
        })
    }
}

fn make_deps(pool: PgPool, store: Arc<FakeRecordingBlobStore>) -> RecordingHashDeps {
    RecordingHashDeps {
        pool,
        store,
        wake: Arc::new(Notify::new()),
        outbox_wake: Some(Arc::new(Notify::new())),
    }
}

async fn storage_key_of(pool: &PgPool, rec_id: Uuid) -> String {
    sqlx::query_scalar("SELECT storage_key FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn wait_for_blocked_lock_on_current_db(pool: &PgPool) {
    for _ in 0..1_000 {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 \
                 FROM pg_locks l \
                 JOIN pg_stat_activity a ON a.pid = l.pid \
                 WHERE a.datname = current_database() \
                   AND NOT l.granted \
             )",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("expected a transaction to block on a PostgreSQL lock");
}

async fn assert_wake_received(notify: &Notify, expected: bool, label: &str) {
    let got = tokio::time::timeout(Duration::from_millis(40), notify.notified())
        .await
        .is_ok();
    assert_eq!(got, expected, "wake permit mismatch for {label}");
}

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
    gate.entered.notified().await;

    // While worker 1 holds the lease on r1, worker 2 must claim nothing (`Idle`) and not read r2.
    assert_eq!(hash_once(&deps2).await.unwrap(), HashOutcome::Idle);
    assert_eq!(store.max_concurrent_verifies(), 1);
    assert_eq!(
        store.verify_calls(),
        vec![(k1.clone(), MAX_RECORDING_BYTES)]
    );

    gate.release.notify_one();
    assert_eq!(w1.await.unwrap(), HashOutcome::Ready);

    // Now worker 2 claims and processes r2.
    assert_eq!(hash_once(&deps2).await.unwrap(), HashOutcome::Ready);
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

    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Failed);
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

#[derive(Clone, Copy)]
enum DeleteTarget {
    Recording,
    Meeting,
    Organization,
}

#[tokio::test]
async fn plan_5b_deleted_before_claim_cleaned_by_worker_for_all_three_targets() {
    let db = TestDb::new().await;
    let store = FakeRecordingBlobStore::new();
    let mut keys = BTreeSet::new();

    for target in [
        DeleteTarget::Recording,
        DeleteTarget::Meeting,
        DeleteTarget::Organization,
    ] {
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
        keys.insert(storage_key_of(&db.pool, rec_id).await);

        match target {
            DeleteTarget::Recording => {
                sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                    .bind(rec_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            DeleteTarget::Meeting => {
                sqlx::query("DELETE FROM meetings WHERE id = $1")
                    .bind(fix.meeting_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            DeleteTarget::Organization => {
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(fix.org_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
        }
    }

    let deps = make_deps(db.pool.clone(), store.clone());
    let (tx_shut, rx_shut) = watch::channel(false);
    let worker = tokio::spawn(run_recording_hash_worker(deps, rx_shut));

    for _ in 0..500 {
        let remaining: i64 =
            sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        if remaining == 0 {
            break;
        }
        tokio::task::yield_now().await;
    }

    tx_shut.send(true).unwrap();
    worker.await.unwrap();

    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
    assert_eq!(
        store.delete_calls().into_iter().collect::<BTreeSet<_>>(),
        keys
    );
    assert!(store.verify_calls().is_empty());
    assert!(store.insert_calls().is_empty());

    db.finish().await;
}

async fn run_uncommitted_delete_during_read_race(pool: &PgPool, target: DeleteTarget) {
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

    let deps = make_deps(pool.clone(), store.clone());
    let worker = tokio::spawn(async move { hash_once(&deps).await.unwrap() });
    gate.entered.notified().await;

    // Hold a real uncommitted delete open across the finish lock acquisition.
    let mut del_tx = pool.begin().await.unwrap();
    match target {
        DeleteTarget::Recording => {
            sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                .bind(rec_id)
                .execute(&mut *del_tx)
                .await
                .unwrap();
        }
        DeleteTarget::Meeting => {
            sqlx::query("DELETE FROM meetings WHERE id = $1")
                .bind(fix.meeting_id)
                .execute(&mut *del_tx)
                .await
                .unwrap();
        }
        DeleteTarget::Organization => {
            sqlx::query("DELETE FROM organizations WHERE id = $1")
                .bind(fix.org_id)
                .execute(&mut *del_tx)
                .await
                .unwrap();
        }
    }

    gate.release.notify_one();
    wait_for_blocked_lock_on_current_db(pool).await;

    del_tx.commit().await.unwrap();

    assert_eq!(worker.await.unwrap(), HashOutcome::Deleted);
    let blobs_for_key: i64 =
        sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
            .bind(&key)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(blobs_for_key, 0);

    let orphan_left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1",
    )
    .bind(&key)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(orphan_left, 0);
    assert_eq!(store.delete_calls(), vec![key]);

    if !matches!(target, DeleteTarget::Organization) {
        sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(fix.org_id)
            .execute(pool)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn plan_5c_uncommitted_delete_during_read_waits_inserts_nothing_and_cleans_orphan() {
    let db = TestDb::new().await;
    for target in [
        DeleteTarget::Recording,
        DeleteTarget::Meeting,
        DeleteTarget::Organization,
    ] {
        run_uncommitted_delete_during_read_race(&db.pool, target).await;
    }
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
    gate1.entered.notified().await;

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
        assert_eq!(w2.take().unwrap().await.unwrap(), HashOutcome::Ready);
    } else {
        gate2.entered.notified().await;
    }

    // Worker 1 wakes up late after losing its lease: must change nothing and delete nothing.
    let inserts_before = store.insert_calls().len();
    gate1.release.notify_one();
    assert_eq!(w1.await.unwrap(), HashOutcome::LeaseLost);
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
        assert_eq!(w2.take().unwrap().await.unwrap(), HashOutcome::Ready);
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

    gate.entered.notified().await;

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
    gate2.entered.notified().await;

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
    entered.notified().await;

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
        gate2.entered.notified().await;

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
        assert_eq!(w2.await.unwrap(), HashOutcome::Ready);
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
async fn orphan_table_skips_used_keys_moves_failed_to_back_and_takes_two_turns_for_25() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // 1. Key still used by a `meeting_recordings` row.
    let active_rec = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let used_by_rec = storage_key_of(&db.pool, active_rec).await;

    // 2. Key still used by a `blobs` row.
    let blob_id = insert_ready_blob(&db.pool, fix.org_id).await;
    let used_by_blob: String = sqlx::query_scalar("SELECT storage_key FROM blobs WHERE id = $1")
        .bind(blob_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();

    for key in [&used_by_rec, &used_by_blob] {
        sqlx::query("INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1)")
            .bind(key)
            .execute(&db.pool)
            .await
            .unwrap();
    }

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

    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 2);
    assert!(store.delete_calls().is_empty());
    let orphan_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(orphan_count, 0);

    // 3. 25 orphan keys take two turns (20 then 5), and a failed delete stays and goes to the back.
    let mut keys_25 = Vec::new();
    for i in 0_i32..25 {
        let key = format!("egress/{}/orphan-{i:02}.mp4", fix.org_id.hyphenated());
        sqlx::query(
            "INSERT INTO meeting_recording_orphan_keys (storage_key, updated_at) \
             VALUES ($1, '2026-01-01T00:00:00Z'::timestamptz + ($2 * interval '1 second'))",
        )
        .bind(&key)
        .bind(i)
        .execute(&db.pool)
        .await
        .unwrap();
        keys_25.push(key);
    }

    // Fail only the first key (`orphan-00`) on turn 1; keys 01..=19 must still be deleted (no starvation).
    store.push_delete_result(
        &keys_25[0],
        Err(RecordingStoreError::Unavailable("s3 timeout".to_owned())),
    );
    let removed_turn_1 = drain_orphan_recording_keys(&deps).await.unwrap();
    assert_eq!(removed_turn_1, 19);

    let left_after_turn_1: Vec<String> = sqlx::query_scalar(
        "SELECT storage_key FROM meeting_recording_orphan_keys ORDER BY updated_at ASC, storage_key ASC",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    // Keys 20..=24 come first; failed `orphan-00` moved to the back.
    assert_eq!(
        left_after_turn_1,
        vec![
            keys_25[20].clone(),
            keys_25[21].clone(),
            keys_25[22].clone(),
            keys_25[23].clone(),
            keys_25[24].clone(),
            keys_25[0].clone(),
        ]
    );

    // Turn 2 deletes keys 20..=24 FIRST, and `orphan-00` LAST (6 total).
    let calls_before_turn_2 = store.delete_calls().len();
    let removed_turn_2 = drain_orphan_recording_keys(&deps).await.unwrap();
    assert_eq!(removed_turn_2, 6);
    assert_eq!(
        &store.delete_calls()[calls_before_turn_2..],
        &[
            keys_25[20].clone(),
            keys_25[21].clone(),
            keys_25[22].clone(),
            keys_25[23].clone(),
            keys_25[24].clone(),
            keys_25[0].clone(),
        ]
    );

    // Insert 25 clean keys to prove 25 healthy keys take exactly two turns (20, then 5).
    for i in 0..25 {
        let key = format!("egress/{}/batch-{i:02}.mp4", fix.org_id.hyphenated());
        sqlx::query("INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1)")
            .bind(&key)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 20);
    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 5);
    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 0);

    // Keep unused helper compiler-clean:
    let _member = insert_member(&db.pool, fix.org_id, "Unused", OrgRole::Member).await;

    single_pool.close().await;
    db.finish().await;
}

async fn wait_for_blocked_advisory_lock_on_current_db(pool: &PgPool) {
    for _ in 0..2_000 {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 \
                 FROM pg_locks l \
                 JOIN pg_stat_activity a ON a.pid = l.pid \
                 WHERE a.datname = current_database() \
                   AND l.locktype = 'advisory' \
                   AND NOT l.granted \
             )",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("expected the hash claim to block on the held advisory lock");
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

    wait_for_blocked_advisory_lock_on_current_db(&db.pool).await;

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
    assert_eq!(worker.await.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Ready
    );

    db.finish().await;
}

#[tokio::test]
async fn late_success_after_failed_and_deleted_recording_deletes_the_file() {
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
    // Worker 1's read is gated; the queued result is the later run that fails the row.
    store.push_verify(
        &key,
        VerifyBehavior::Gated {
            gate: gate.clone(),
            result: Ok(FakeRecordingBlobStore::default_verified()),
        },
    );
    store.push_verify(
        &key,
        VerifyBehavior::Immediate(Err(RecordingStoreError::Missing)),
    );

    let deps = make_deps(db.pool.clone(), store.clone());
    let worker_deps = deps.clone();
    let worker = tokio::spawn(async move { hash_once(&worker_deps).await.unwrap() });
    gate.entered.notified().await;

    // A second run takes the row (expired lease), fails it, and the row is then deleted.
    sqlx::query(
        "UPDATE meeting_recordings SET processing_lease_until = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Failed);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Failed
    );
    // The trigger stores only rows deleted while `processing`, so nothing is recorded here.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let orphans: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(orphans, 0);

    // The late worker must still see to its own file: inserted as an orphan, then drained.
    gate.release.notify_one();
    assert_eq!(worker.await.unwrap(), HashOutcome::Deleted);
    assert_eq!(store.delete_calls(), vec![key.clone()]);
    let orphans: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(orphans, 0);
    let blobs_for_key: i64 =
        sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
            .bind(&key)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(blobs_for_key, 0);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn late_success_after_ready_and_deleted_recording_keeps_file_blob_stays() {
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
    // The later run that completes while worker 1 is stalled.
    store.push_verify(
        &key,
        VerifyBehavior::Immediate(Ok(FakeRecordingBlobStore::default_verified())),
    );

    let deps = make_deps(db.pool.clone(), store.clone());
    let worker_deps = deps.clone();
    let worker = tokio::spawn(async move { hash_once(&worker_deps).await.unwrap() });
    gate.entered.notified().await;

    // A second run takes the row (expired lease) and makes it `ready` with a blob row.
    sqlx::query(
        "UPDATE meeting_recordings SET processing_lease_until = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Ready
    );

    // The ready row is deleted while its blob row stays: the trigger stores nothing,
    // and the blob row is what must keep the object alive.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let blob_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
        .bind(&key)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(blob_rows, 1);

    gate.release.notify_one();
    assert_eq!(worker.await.unwrap(), HashOutcome::Deleted);
    // The drain's in-use check, not the late worker, decides about the delete.
    assert!(store.delete_calls().is_empty());
    let orphans: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(orphans, 0);
    let blob_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
        .bind(&key)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(blob_rows, 1);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn drain_delete_timeout_keeps_key_and_tries_next_keys() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let k_slow = format!("egress/{}/drain-slow.mp4", fix.org_id.hyphenated());
    let k_next = format!("egress/{}/drain-next.mp4", fix.org_id.hyphenated());
    for (i, key) in [&k_slow, &k_next].iter().enumerate() {
        sqlx::query(
            "INSERT INTO meeting_recording_orphan_keys (storage_key, updated_at) \
             VALUES ($1, '2026-01-01T00:00:00Z'::timestamptz + ($2 * interval '1 second'))",
        )
        .bind(key)
        .bind(i as i32)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let store = FakeRecordingBlobStore::new();
    store.push_delete_hang(&k_slow, Arc::new(Notify::new()));
    let deps = make_deps(db.pool.clone(), store.clone());
    let timings = HashWorkerTimings {
        delete_timeout: Duration::from_millis(50),
        ..HashWorkerTimings::DEFAULT
    };

    // The delete that never answers counts as failed: its key stays for a later turn
    // and the remaining keys are still tried.
    let removed = drain_orphan_recording_keys_with(&deps, timings, None)
        .await
        .unwrap();
    assert_eq!(removed, 1);
    assert_eq!(store.delete_calls(), vec![k_slow.clone(), k_next.clone()]);
    let left: Vec<String> =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recording_orphan_keys")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(left, vec![k_slow]);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn drain_shutdown_ends_promptly_during_hung_delete() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let k_slow = format!("egress/{}/drain-shut-slow.mp4", fix.org_id.hyphenated());
    let k_next = format!("egress/{}/drain-shut-next.mp4", fix.org_id.hyphenated());
    for (i, key) in [&k_slow, &k_next].iter().enumerate() {
        sqlx::query(
            "INSERT INTO meeting_recording_orphan_keys (storage_key, updated_at) \
             VALUES ($1, '2026-01-01T00:00:00Z'::timestamptz + ($2 * interval '1 second'))",
        )
        .bind(key)
        .bind(i as i32)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let store = FakeRecordingBlobStore::new();
    let entered = Arc::new(Notify::new());
    store.push_delete_hang(&k_slow, entered.clone());
    let deps = make_deps(db.pool.clone(), store.clone());
    // A delete timeout an order of magnitude longer than the test: only shutdown may end it.
    let timings = HashWorkerTimings {
        delete_timeout: Duration::from_secs(60),
        ..HashWorkerTimings::DEFAULT
    };
    let (tx_shut, mut rx_shut) = watch::channel(false);
    let drain_deps = deps.clone();
    let drain = tokio::spawn(async move {
        drain_orphan_recording_keys_with(&drain_deps, timings, Some(&mut rx_shut)).await
    });

    entered.notified().await;
    tx_shut.send(true).unwrap();
    let removed = tokio::time::timeout(Duration::from_secs(2), drain)
        .await
        .expect("drain must end promptly when shutdown is set")
        .unwrap()
        .unwrap();
    assert_eq!(removed, 0);
    // The hung key was being deleted; it stays, and the next key was never tried.
    assert_eq!(store.delete_calls(), vec![k_slow.clone()]);
    let left: Vec<String> =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recording_orphan_keys")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(left.len(), 2);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}
