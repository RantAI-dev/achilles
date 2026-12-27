//! Helpers for the tests of the recorder control functions: a keyring, a control over a pool, a
//! fake store that answers for the size of a composed file, short reads of the job rows, and a
//! capture of what the code under test logs.

use std::collections::HashMap;
use std::fmt::{self, Write as _};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_meetings::recordings_for_test::{lock_recording, to_stopping};
use achilles_meetings::{
    BoxFuture, LogKeyring, LogObjectMeta, Missing, RecorderControl, RecordingEndReason,
    RecordingOutputStore, RecordingStatus, RecordingStoreError,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

use crate::recordings_composing_support::{
    add_log_object, run_to_composing, rust_recording_in, start_rust_recording,
};
use crate::recordings_support::RecordingFixture;

pub const MASTER_KEY: [u8; 32] = [0x5a; 32];

pub fn keyring() -> LogKeyring {
    LogKeyring::new(MASTER_KEY)
}

pub fn control(pool: &PgPool) -> RecorderControl {
    RecorderControl::new(pool.clone(), keyring())
}

/// A second pool on the same database, as another process would hold: it shares nothing with
/// the first but the rows.
pub async fn second_pool(pool: &PgPool) -> PgPool {
    PgPoolOptions::new()
        .max_connections(4)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap()
}

/// Makes the key row of a recording one that [`keyring`] can derive the key from.
pub async fn adopt_key(pool: &PgPool, recording_id: Uuid) {
    let done = sqlx::query(
        "UPDATE meeting_recording_log_keys SET master_key_id = $2 WHERE recording_id = $1",
    )
    .bind(recording_id)
    .bind(keyring().master_key_id())
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(done.rows_affected(), 1, "a key row to adopt");
}

/// A `rust` recording that waits for its recorder: `starting`, capture job queued, usable key.
pub async fn waiting_recording(pool: &PgPool, fix: &RecordingFixture) -> Uuid {
    let id = start_rust_recording(pool, fix).await;
    adopt_key(pool, id).await;
    id
}

/// A `rust` recording whose capture ended with `objects` log objects: `composing`, compose job
/// queued, usable key.
pub async fn waiting_compose(pool: &PgPool, fix: &RecordingFixture, objects: i32) -> Uuid {
    let id = rust_recording_in(pool, fix, RecordingStatus::Recording).await;
    adopt_key(pool, id).await;
    for seq in 0..objects {
        add_log_object(pool, id, 1, seq).await;
    }
    assert!(run_to_composing(pool, id, RecordingEndReason::HostStopped, Some(60)).await);
    id
}

pub async fn stop_recording(pool: &PgPool, recording_id: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    lock_recording(&mut tx, recording_id).await.unwrap();
    assert!(
        to_stopping(&mut tx, recording_id, RecordingEndReason::HostStopped)
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
}

/// The meta of a small log object at position `seq`. The hash is made from `seq`.
pub fn meta(seq: u32) -> LogObjectMeta {
    #[allow(clippy::cast_possible_truncation, reason = "a test value")]
    let fill = seq as u8;
    LogObjectMeta {
        seq,
        first_us: 1_000 + i64::from(seq),
        last_us: 2_000 + i64::from(seq),
        bytes: 4096,
        sha256: [fill; 32],
        missing: Missing::default(),
    }
}

/// Runs `sql` with the recording id as `$1` and returns its one value.
pub async fn scalar<T>(pool: &PgPool, sql: &str, recording_id: Uuid) -> T
where
    T: for<'r> sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres> + Send + Unpin,
{
    sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn exec(pool: &PgPool, sql: &str, recording_id: Uuid) {
    sqlx::query(AssertSqlSafe(sql.to_owned()))
        .bind(recording_id)
        .execute(pool)
        .await
        .unwrap();
}

/// Lets the lease of a running job run out.
pub async fn expire_lease(pool: &PgPool, recording_id: Uuid, kind: &str) {
    let done = sqlx::query(
        "UPDATE meeting_recording_jobs SET lease_until = clock_timestamp() - interval '1 second' \
         WHERE recording_id = $1 AND kind = $2 AND status = 'running'",
    )
    .bind(recording_id)
    .bind(kind)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(done.rows_affected(), 1, "a running job to expire");
}

/// Seconds from now until the lease of a job ends.
pub async fn lease_seconds(pool: &PgPool, recording_id: Uuid, kind: &str) -> f64 {
    sqlx::query_scalar(
        "SELECT extract(epoch FROM lease_until - clock_timestamp())::float8 \
         FROM meeting_recording_jobs WHERE recording_id = $1 AND kind = $2",
    )
    .bind(recording_id)
    .bind(kind)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Seconds from now until the compose job may be claimed again.
pub async fn compose_wait_seconds(pool: &PgPool, recording_id: Uuid) -> f64 {
    scalar(
        pool,
        "SELECT extract(epoch FROM next_at - now())::float8 FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'compose'",
        recording_id,
    )
    .await
}

/// Makes a waiting compose job due `seconds_ago`.
pub async fn make_compose_due(pool: &PgPool, recording_id: Uuid, seconds_ago: i32) {
    sqlx::query(
        "UPDATE meeting_recording_jobs SET next_at = now() - ($2 * interval '1 second') \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(recording_id)
    .bind(seconds_ago)
    .execute(pool)
    .await
    .unwrap();
}

/// What the fake store says about a key.
#[derive(Default)]
pub struct FakeOutputStore {
    sizes: Mutex<HashMap<String, Result<u64, RecordingStoreError>>>,
    calls: Mutex<Vec<String>>,
    /// When set, every call checks that it can take each connection of this pool: the caller
    /// holds none, so it is in no transaction.
    idle_pool: Mutex<Option<(PgPool, u32)>>,
    saw_busy_pool: Mutex<bool>,
}

impl FakeOutputStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn put(&self, key: &str, size: u64) {
        self.sizes.lock().unwrap().insert(key.to_owned(), Ok(size));
    }

    pub fn fail(&self, key: &str, err: RecordingStoreError) {
        self.sizes.lock().unwrap().insert(key.to_owned(), Err(err));
    }

    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }

    pub fn expect_idle_pool(&self, pool: &PgPool, connections: u32) {
        *self.idle_pool.lock().unwrap() = Some((pool.clone(), connections));
    }

    pub fn saw_busy_pool(&self) -> bool {
        *self.saw_busy_pool.lock().unwrap()
    }
}

impl RecordingOutputStore for FakeOutputStore {
    fn output_size<'a>(
        &'a self,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<u64, RecordingStoreError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(storage_key.to_owned());
            let idle_pool = self.idle_pool.lock().unwrap().clone();
            if let Some((pool, connections)) = idle_pool {
                let mut held = Vec::new();
                for _ in 0..connections {
                    match tokio::time::timeout(Duration::from_secs(2), pool.acquire()).await {
                        Ok(Ok(conn)) => held.push(conn),
                        _ => *self.saw_busy_pool.lock().unwrap() = true,
                    }
                }
            }
            self.sizes
                .lock()
                .unwrap()
                .get(storage_key)
                .cloned()
                .unwrap_or(Err(RecordingStoreError::Missing))
        })
    }
}

/// Collects every log event of this thread while it lives, one line each: the level, the
/// target and every field as `name=value`. A test on the current-thread runtime logs on this
/// thread only.
pub struct LogCapture {
    lines: Arc<Mutex<Vec<String>>>,
    _guard: tracing::subscriber::DefaultGuard,
    /// While only one subscriber lives, `tracing` judges a new log call by the subscriber of
    /// the thread that reaches it first. Another test's thread has none, and the call would
    /// stay off for every thread. A second, silent one makes `tracing` ask each of them.
    _second: tracing::Dispatch,
}

impl LogCapture {
    pub fn start() -> Self {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let guard = tracing::subscriber::set_default(LogCollector(Arc::clone(&lines)));
        Self {
            lines,
            _guard: guard,
            _second: second,
        }
    }

    pub fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().clone()
    }
}

struct LogCollector(Arc<Mutex<Vec<String>>>);

impl tracing::Subscriber for LogCollector {
    fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
        true
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        let meta = event.metadata();
        let mut line = LogLine(format!("{} {}:", meta.level(), meta.target()));
        event.record(&mut line);
        self.0.lock().unwrap().push(line.0);
    }

    fn enter(&self, _: &tracing::span::Id) {}

    fn exit(&self, _: &tracing::span::Id) {}
}

struct LogLine(String);

impl tracing::field::Visit for LogLine {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn fmt::Debug) {
        let _ = write!(self.0, " {}={value:?}", field.name());
    }
}
