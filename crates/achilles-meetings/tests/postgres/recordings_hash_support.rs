//! Shared fake recording blob store and helpers for the recording hash worker tests.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_meetings::{
    BoxFuture, NewRecordingBlob, RecordingBlobStore, RecordingHashDeps, RecordingStoreError,
    VerifiedRecording,
};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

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

pub(crate) enum DeleteBehavior {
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
pub(crate) struct FakeStoreState {
    verify_scripts: HashMap<String, VecDeque<VerifyBehavior>>,
    insert_scripts: HashMap<String, VecDeque<Result<(), RecordingStoreError>>>,
    delete_scripts: HashMap<String, VecDeque<DeleteBehavior>>,
    verify_calls: Vec<(String, u64)>,
    insert_calls: Vec<RecordedBlobInsert>,
    delete_calls: Vec<String>,
    pub(crate) write_before_insert_fail: bool,
}

#[derive(Default)]
pub(crate) struct FakeRecordingBlobStore {
    pub(crate) state: Mutex<FakeStoreState>,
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
            file_type: achilles_meetings::RecordingFileType::Mp4,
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

    pub(crate) fn max_concurrent_verifies(&self) -> usize {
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
                     VALUES ($1, $2, $3, $4, $7, $5, 'ready', $6, now() + interval '1 day', now())",
                )
                .bind(blob_id)
                .bind(blob.org_id)
                .bind(blob.verified.sha256.as_slice())
                .bind(blob.verified.size_bytes)
                .bind(blob.filename)
                .bind(blob.storage_key)
                .bind(blob.verified.file_type.content_type())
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

pub(crate) async fn wait_for_blocked_lock_on_current_db(pool: &PgPool, advisory_only: bool) {
    for _ in 0..2_000 {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 \
                 FROM pg_locks l \
                 JOIN pg_stat_activity a ON a.pid = l.pid \
                 WHERE a.datname = current_database() \
                   AND NOT l.granted \
                   AND (NOT $1 OR l.locktype = 'advisory') \
             )",
        )
        .bind(advisory_only)
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("expected a transaction to block on a PostgreSQL lock");
}

pub(crate) async fn assert_wake_received(notify: &Notify, expected: bool, label: &str) {
    let got = tokio::time::timeout(Duration::from_millis(40), notify.notified())
        .await
        .is_ok();
    assert_eq!(got, expected, "wake permit mismatch for {label}");
}
