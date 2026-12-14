//! PostgreSQL tests for the recording hash worker, `RecordingBlobStore` port, lease fencing,
//! delete races, retry backoff, shutdown give-back, and orphan key cleanup.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_meetings::recordings_for_test::{
    HashWorkerTimings, hash_once_with_timings, run_recording_hash_worker_with_timings,
};
use achilles_meetings::{
    BoxFuture, HashOutcome, MAX_RECORDING_BYTES, NewRecordingBlob, RecordingBlobStore,
    RecordingEndReason, RecordingHashDeps, RecordingStatus, RecordingStoreError, VerifiedRecording,
    hash_once, run_recording_hash_worker,
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::{
    add_roster_with_all_states, create_recording_in_status, recording_status_and_reason,
    setup_live_meeting,
};

#[derive(Clone)]
pub(crate) struct VerifyGate {
    pub(crate) entered: Arc<Notify>,
    pub(crate) release: Arc<Notify>,
}

pub(crate) enum VerifyBehavior {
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
pub(crate) struct RecordedBlobInsert {
    pub(crate) org_id: Uuid,
    pub(crate) storage_key: String,
    pub(crate) filename: String,
    pub(crate) size_bytes: i64,
    pub(crate) sha256: [u8; 32],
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
pub(crate) struct FakeRecordingBlobStore {
    state: Mutex<FakeStoreState>,
    in_flight_verifies: AtomicUsize,
    max_in_flight_verifies: AtomicUsize,
    verify_conn_check_pool: Mutex<Option<PgPool>>,
    delete_conn_check_pool: Mutex<Option<PgPool>>,
}

impl FakeRecordingBlobStore {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub(crate) fn default_verified() -> VerifiedRecording {
        VerifiedRecording {
            size_bytes: 8192,
            sha256: [0xAB; 32],
        }
    }

    pub(crate) fn push_verify(&self, key: &str, behavior: VerifyBehavior) {
        self.state
            .lock()
            .unwrap()
            .verify_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(behavior);
    }

    pub(crate) fn push_insert_result(&self, key: &str, res: Result<(), RecordingStoreError>) {
        self.state
            .lock()
            .unwrap()
            .insert_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(res);
    }

    pub(crate) fn push_delete_result(&self, key: &str, res: Result<(), RecordingStoreError>) {
        self.state
            .lock()
            .unwrap()
            .delete_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(DeleteBehavior::Result(res));
    }

    pub(crate) fn push_delete_hang(&self, key: &str, entered: Arc<Notify>) {
        self.state
            .lock()
            .unwrap()
            .delete_scripts
            .entry(key.to_owned())
            .or_default()
            .push_back(DeleteBehavior::HangForever { entered });
    }

    pub(crate) fn verify_calls(&self) -> Vec<(String, u64)> {
        self.state.lock().unwrap().verify_calls.clone()
    }

    pub(crate) fn insert_calls(&self) -> Vec<RecordedBlobInsert> {
        self.state.lock().unwrap().insert_calls.clone()
    }

    pub(crate) fn delete_calls(&self) -> Vec<String> {
        self.state.lock().unwrap().delete_calls.clone()
    }

    fn max_concurrent_verifies(&self) -> usize {
        self.max_in_flight_verifies.load(Ordering::SeqCst)
    }

    pub(crate) fn set_conn_check_pools(&self, pool: PgPool) {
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

pub(crate) fn make_deps(pool: PgPool, store: Arc<FakeRecordingBlobStore>) -> RecordingHashDeps {
    RecordingHashDeps {
        pool,
        store,
        wake: Arc::new(Notify::new()),
        outbox_wake: Some(Arc::new(Notify::new())),
    }
}

pub(crate) async fn storage_key_of(pool: &PgPool, rec_id: Uuid) -> String {
    sqlx::query_scalar("SELECT storage_key FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(crate) async fn wait_for_blocked_lock_on_current_db(pool: &PgPool) {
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

pub(crate) async fn assert_wake_received(notify: &Notify, expected: bool, label: &str) {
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

    gate_a.entered.notified().await;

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
    entered_b.notified().await;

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
        assert_eq!(handle_a.await.unwrap(), HashOutcome::LeaseLost);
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
    gate.entered.notified().await;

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

    gate.release.notify_one();
    assert_eq!(worker.await.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Ready
    );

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
