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
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use achilles_workspace::storage::{
    STORAGE_RECONCILE_UNLOCK_TIMEOUT, run_storage_reconcile_loop_with_page_size,
    run_storage_reconcile_once,
};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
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
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE FUNCTION fail_org_ledger() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN RAISE EXCEPTION 'injected failure' USING ERRCODE = '{sqlstate}'; END $$"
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

/// One `warn!` event as the test saw it: its fields as text.
struct Recorded {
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
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|event| {
                event.field("org_id").as_deref() == Some(org.to_string().as_str())
                    && event.field("error").is_some()
            })
            .count()
    }

    /// Whether a whole pass has failed and been logged by the loop (an `error` with no org).
    fn pass_failed(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.field("org_id").is_none() && event.field("error").is_some())
    }
}

/// Copies each event into an [`Events`] log.
struct Recorder(Arc<Mutex<Vec<Recorded>>>);

impl<S: Subscriber> Layer<S> for Recorder {
    fn on_event(&self, event: &Event<'_>, _context: Context<'_, S>) {
        let mut collected = Collected(Vec::new());
        event.record(&mut collected);
        self.0.lock().unwrap().push(Recorded {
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

#[test]
fn the_lock_release_has_a_time_limit() {
    assert_eq!(
        STORAGE_RECONCILE_UNLOCK_TIMEOUT,
        Duration::from_secs(5),
        "releasing the pass's advisory lock is bounded, so a hung session cannot hold the loop"
    );
}
