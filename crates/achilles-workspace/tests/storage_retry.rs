#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
// The fixtures are shared with the `storage` target, which uses the rest of them.
#![allow(dead_code, reason = "shared storage fixtures, only some are used here")]
//! The daily storage repair after a failure past the organization list. A retryable failure of one
//! organization fails the pass, so the loop retries it after the retry delay (15 minutes in
//! production) instead of waiting out the daily interval. A permanent failure keeps the daily
//! schedule. Releasing the pass's advisory lock carries a time limit of its own. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.
//!
//! The `storage` acceptance target beside this file is protected (`tests/storage/` in
//! `.agents/protected-paths`), so these tests live in their own target and reuse its fixtures by
//! path without touching a protected file.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "storage/support.rs"]
mod support;

use std::fmt;
use std::str::FromStr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use achilles_workspace::storage::{
    STORAGE_RECONCILE_RETRY_DELAY, run_storage_reconcile_loop_with_page_size,
    run_storage_reconcile_once,
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::{Context, SubscriberExt};
use uuid::Uuid;

use support::TestDb;

/// Long enough that the loop never runs a second pass on its interval during a test.
const HOUR: Duration = Duration::from_secs(3_600);

/// The retry delay the loop tests pass instead of the production 15 minutes.
const RETRY: Duration = Duration::from_millis(250);

/// An org with one live file whose blob has no refs row and no ledger row: drift for the pass.
async fn drifted_org(pool: &PgPool) -> Uuid {
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let blob = support::ready_blob(pool, org, 40).await;
    let asset = support::asset(pool, org, owner, "file").await;
    let version = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id) \
         VALUES ($1, $2, $3, 1, $4, NULL)",
    )
    .bind(version)
    .bind(org)
    .bind(asset)
    .bind(blob)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
        .bind(asset)
        .bind(version)
        .execute(pool)
        .await
        .unwrap();
    org
}

/// Makes every insert of `org`'s ledger row raise with `sqlstate`, so only its reconcile fails.
/// A retryable code (40001, a serialization failure) models a conflict that clears. A constraint
/// code (23514) models a failure that stays until someone fixes the data.
async fn fail_org_ledger_inserts(pool: &PgPool, org: Uuid, sqlstate: &str) {
    fail_org_ledger_inserts_using(pool, org, &format!("ERRCODE = '{sqlstate}'")).await;
}

/// [`fail_org_ledger_inserts`] with the `RAISE ... USING` options given, so a test can also set
/// the table and constraint a foreign key violation names.
async fn fail_org_ledger_inserts_using(pool: &PgPool, org: Uuid, using: &str) {
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE FUNCTION fail_org_ledger() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN RAISE EXCEPTION 'injected failure' USING {using}; END $$"
    )))
    .execute(pool)
    .await
    .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE TRIGGER fail_org_ledger BEFORE INSERT ON workspace_org_storage \
         FOR EACH ROW WHEN (NEW.org_id = '{org}'::uuid) EXECUTE FUNCTION fail_org_ledger()"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Removes the trigger and function [`fail_org_ledger_inserts`] created.
async fn stop_failing_org_ledger_inserts(pool: &PgPool) {
    sqlx::raw_sql("DROP TRIGGER fail_org_ledger ON workspace_org_storage")
        .execute(pool)
        .await
        .unwrap();
    sqlx::raw_sql("DROP FUNCTION fail_org_ledger()")
        .execute(pool)
        .await
        .unwrap();
}

/// The message the loop logs when a whole pass fails.
const PASS_FAILED_MESSAGE: &str = "storage reconcile pass failed";

/// One event as the test saw it: its level and its fields as text.
struct Recorded {
    level: Level,
    fields: Vec<(String, String)>,
}

impl Recorded {
    fn field(&self, name: &str) -> Option<String> {
        self.fields
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    }
}

/// The events the process logged, copied by [`Recorder`].
#[derive(Default)]
struct Events(Arc<Mutex<Vec<Recorded>>>);

/// The process-wide event log. It becomes the global subscriber on first use: a thread-local
/// default is not enough, because a callsite a sibling test has cached as disabled would never
/// record. The loop tests share it, so each one filters by its own organization.
fn event_log() -> &'static Events {
    static EVENTS: OnceLock<Events> = OnceLock::new();
    EVENTS.get_or_init(|| {
        let events = Events::default();
        let subscriber = tracing_subscriber::registry().with(Recorder(Arc::clone(&events.0)));
        // Set once per process; a subscriber set earlier by another test keeps the global default.
        let _ = tracing::subscriber::set_global_default(subscriber);
        events
    })
}

impl Events {
    /// How many times `org`'s reconcile has failed and been logged.
    fn org_failures(&self, org: Uuid) -> usize {
        self.org_failure_events(org).len()
    }

    /// The level and message of each log line that reports a failure of `org`'s reconcile.
    fn org_failure_events(&self, org: Uuid) -> Vec<(Level, String)> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|event| {
                event.field("org_id").as_deref() == Some(org.to_string().as_str())
                    && event.field("error").is_some()
            })
            .map(|event| (event.level, event.field("message").unwrap_or_default()))
            .collect()
    }

    /// Whether the loop has logged a failed pass. It logs that message once per failed pass, and an
    /// organization's own failure logs a different one.
    fn pass_failed(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.field("message").as_deref() == Some(PASS_FAILED_MESSAGE))
    }
}

/// Copies each event into an [`Events`] log.
struct Recorder(Arc<Mutex<Vec<Recorded>>>);

impl<S: Subscriber> Layer<S> for Recorder {
    fn on_event(&self, event: &Event<'_>, _context: Context<'_, S>) {
        let mut collected = Collected(Vec::new());
        event.record(&mut collected);
        self.0.lock().unwrap().push(Recorded {
            level: *event.metadata().level(),
            fields: collected.0,
        });
    }
}

struct Collected(Vec<(String, String)>);

impl Visit for Collected {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.0.push((field.name().to_owned(), value.to_owned()));
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.0.push((field.name().to_owned(), format!("{value:?}")));
    }
}

/// Polls `done` every 10 ms for up to 20 s. Yields between polls, so the spawned loop runs.
async fn wait_until(mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "the loop did not finish in time");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Waits for a spawned loop to return after its shutdown signal, and fails if it panicked.
async fn join_within(task: JoinHandle<()>) {
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the loop returns after shutdown")
        .expect("the loop does not panic");
}

#[tokio::test]
async fn a_pass_with_a_failing_org_is_a_failed_pass() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    // The failing org reads first (created first, so the smaller id in the pass's order).
    let failing = drifted_org(pool).await;
    let healthy = drifted_org(pool).await;
    // A serialization failure is a conflict that the next pass clears, so the pass counts as failed.
    fail_org_ledger_inserts(pool, failing, "40001").await;

    let result = tokio::time::timeout(Duration::from_secs(10), run_storage_reconcile_once(pool))
        .await
        .expect("one pass finishes within the limit");

    assert!(
        result.is_err(),
        "a pass whose organization failed with a retryable error is a failed pass, \
         so the loop schedules the retry delay instead of the daily interval"
    );
    assert_eq!(
        support::ledger(pool, healthy).await,
        (40, 0, 0),
        "the pass still repairs the other organizations"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_permanently_failing_org_keeps_the_pass_a_success() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let failing = drifted_org(pool).await;
    let healthy = drifted_org(pool).await;
    // A constraint violation stays until someone fixes the data, so the pass is not retried soon.
    fail_org_ledger_inserts(pool, failing, "23514").await;

    let result = tokio::time::timeout(Duration::from_secs(10), run_storage_reconcile_once(pool))
        .await
        .expect("one pass finishes within the limit");

    assert!(
        result.unwrap(),
        "a permanent organization failure keeps the pass a success, so the daily schedule holds"
    );
    assert_eq!(
        support::ledger(pool, healthy).await,
        (40, 0, 0),
        "the pass still repairs the other organizations"
    );
    db.finish().await;
}

#[tokio::test]
async fn the_loop_retries_soon_after_an_org_fails_mid_pass() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = drifted_org(&pool).await;
    fail_org_ledger_inserts(&pool, org, "40001").await;
    let events = event_log();
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop_with_page_size(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        100,
        RETRY,
        shutdown,
    ));

    wait_until(|| events.pass_failed()).await;
    stop_failing_org_ledger_inserts(&pool).await;
    // The repair can only happen on the next pass. Within 20 s it must be the retry (250 ms
    // here), not the hour-long interval: a pass that swallowed the org failure would sleep
    // out the interval and this wait would time out.
    let repaired = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if support::ledger(&pool, org).await == (40, 0, 0) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(
        repaired.is_ok(),
        "the next pass runs after the retry delay and repairs the org"
    );
    stop.send(true).unwrap();
    join_within(task).await;
    db.finish().await;
}

#[tokio::test]
async fn the_loop_keeps_the_daily_schedule_after_a_permanent_org_failure() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = drifted_org(&pool).await;
    fail_org_ledger_inserts(&pool, org, "23514").await;
    let events = event_log();
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop_with_page_size(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        100,
        RETRY,
        shutdown,
    ));

    wait_until(|| events.org_failures(org) > 0).await;
    // A failed pass would run again after RETRY (250 ms here). The daily schedule waits an hour.
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        events.org_failures(org),
        1,
        "the pass kept its daily schedule: no retry ran"
    );
    stop.send(true).unwrap();
    join_within(task).await;
    db.finish().await;
}

/// Runs one pass in which `org`'s ledger insert raises `sqlstate`, and returns whether the pass
/// failed. The healthy organization must still be repaired either way.
async fn pass_fails_when_org_raises(sqlstate: &str) -> bool {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let failing = drifted_org(pool).await;
    let healthy = drifted_org(pool).await;
    fail_org_ledger_inserts(pool, failing, sqlstate).await;

    let result = tokio::time::timeout(Duration::from_secs(10), run_storage_reconcile_once(pool))
        .await
        .expect("one pass finishes within the limit");

    assert_eq!(
        support::ledger(pool, healthy).await,
        (40, 0, 0),
        "the pass still repairs the other organizations"
    );
    db.finish().await;
    result.is_err()
}

/// A failover or restart ends the session with 57P01. It clears on the next pass, so the pass
/// counts as failed and the loop retries it soon.
#[tokio::test]
async fn a_failover_that_ends_the_session_is_a_failed_pass() {
    assert!(
        pass_fails_when_org_raises("57P01").await,
        "an admin shutdown (57P01) clears on a fresh pass, so it is a failed pass"
    );
}

/// A statement timeout (57014) is a slow statement, not bad data, so the pass counts as failed.
#[tokio::test]
async fn a_statement_timeout_is_a_failed_pass() {
    assert!(
        pass_fails_when_org_raises("57014").await,
        "a statement timeout (57014) clears on a fresh pass, so it is a failed pass"
    );
}

/// An organization deleted after the pass read it fails its ledger insert on the foreign key to
/// `organizations`. Nothing is left to repair, so the pass logs a warning, keeps the daily
/// schedule, and does not promise a retry.
#[tokio::test]
async fn an_org_deleted_mid_pass_is_a_warning_with_no_retry() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = drifted_org(&pool).await;
    fail_org_ledger_inserts_using(
        &pool,
        org,
        "ERRCODE = '23503', TABLE = 'workspace_org_storage', \
         CONSTRAINT = 'workspace_org_storage_org_id_fkey'",
    )
    .await;
    let events = event_log();
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop_with_page_size(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        100,
        RETRY,
        shutdown,
    ));

    wait_until(|| events.org_failures(org) > 0).await;
    // A retry would run after RETRY (250 ms here). The daily schedule waits an hour.
    tokio::time::sleep(Duration::from_secs(2)).await;
    let failures = events.org_failure_events(org);
    assert_eq!(
        failures.len(),
        1,
        "the pass kept its daily schedule: no retry ran"
    );
    let (level, message) = &failures[0];
    assert_eq!(
        *level,
        Level::WARN,
        "a deleted organization is expected, so it is logged at warn: {message}"
    );
    assert!(
        !message.contains("retries"),
        "a deleted organization has nothing for a retry to repair: {message}"
    );
    stop.send(true).unwrap();
    join_within(task).await;
    stop_failing_org_ledger_inserts(&pool).await;
    db.finish().await;
}

/// A failed pass waits the production retry delay: 15 minutes, so a short outage does not
/// cost a whole day of reconciliation.
#[test]
fn the_retry_delay_is_fifteen_minutes() {
    assert_eq!(STORAGE_RECONCILE_RETRY_DELAY, Duration::from_secs(900));
}

/// The statement that releases the pass's advisory lock. The proxy stalls the session that sends it.
const UNLOCK_SQL: &[u8] = b"pg_advisory_unlock";

/// Starts a TCP proxy in front of PostgreSQL at `host:port` and returns the port it listens on.
/// Each client connection is forwarded until it sends `pg_advisory_unlock`. From then on the proxy
/// forwards nothing more from that client, so the release never reaches the server and never
/// returns: a stalled session. A close from the client still closes the upstream socket, as a
/// kernel would, so the server ends the session and frees its advisory lock.
async fn start_stalling_proxy(host: String, port: u16) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (client, _) = listener.accept().await.unwrap();
            let host = host.clone();
            tokio::spawn(async move {
                let Ok(server) = TcpStream::connect((host.as_str(), port)).await else {
                    return;
                };
                let (mut client_read, mut client_write) = client.into_split();
                let (mut server_read, mut server_write) = server.into_split();
                let to_client = tokio::spawn(async move {
                    let mut buf = vec![0_u8; 16 * 1024];
                    loop {
                        match server_read.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if client_write.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
                let mut stalled = false;
                let mut buf = vec![0_u8; 16 * 1024];
                loop {
                    match client_read.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = &buf[..n];
                            if !stalled && chunk.windows(UNLOCK_SQL.len()).any(|w| w == UNLOCK_SQL)
                            {
                                stalled = true;
                            }
                            if !stalled && server_write.write_all(chunk).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                // The client closed its side: close the upstream socket too, as a kernel would.
                drop(server_write);
                to_client.abort();
            });
        }
    });
    local
}

/// The advisory locks held in `pool`'s database, counted in `pg_locks`.
async fn advisory_locks_held(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted \
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A pass whose lock session stalls on the release returns within the release limit, frees the
/// lock once the session closes, and leaves the next pass free to take it.
#[tokio::test]
async fn the_lock_release_returns_when_the_session_stalls() {
    let db = TestDb::new().await;
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let opts = PgConnectOptions::from_str(&url).unwrap();
    let port = start_stalling_proxy(opts.get_host().to_owned(), opts.get_port()).await;
    let proxied = PgPoolOptions::new()
        .max_connections(4)
        .connect_with(opts.host("127.0.0.1").port(port).database(db.db_name()))
        .await
        .unwrap();

    // Without a release limit the pass never returns, and this outer limit fails the test.
    let started = Instant::now();
    let first = tokio::time::timeout(
        Duration::from_secs(20),
        run_storage_reconcile_once(&proxied),
    )
    .await
    .expect("the pass did not return within 20 s: the lock release has no time limit");
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_secs(4),
        "the release did not stall ({elapsed:?}), so this test proves nothing"
    );
    // The release limit is 5 s. The bound leaves 7 s for the rest of the pass on a busy runner,
    // and is still far below the 20 s outer limit that proves the hang.
    assert!(
        elapsed < Duration::from_secs(12),
        "the release took {elapsed:?}, more than the 5 s release limit and a 7 s margin"
    );
    assert!(first.unwrap(), "the first pass was skipped");

    // The proxy closed the stalled session, so PostgreSQL frees the lock shortly after.
    let mut held = advisory_locks_held(&db.pool).await;
    let deadline = Instant::now() + Duration::from_secs(5);
    while held > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
        held = advisory_locks_held(&db.pool).await;
    }
    assert_eq!(held, 0, "the advisory lock is still held");

    let second = run_storage_reconcile_once(&proxied).await;
    assert!(
        second.unwrap(),
        "the second pass was skipped: the lock leaked"
    );

    proxied.close().await;
    db.finish().await;
}
