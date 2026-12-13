#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Recovery of exhausted `failed` jobs: which rows a pass runs, how the wait
//! before a run grows, how failures are recorded in place, and how passes
//! stop and restart. PostgreSQL tests (`--features pg-tests`).

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobOutcome, JobRegistry, RecoveryPolicy, RunReport,
    ScheduledJobHandler, recover_failed_jobs, run_due_job, run_recovery_every,
};
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use pg::TestDb;

const WEEK: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Clone)]
enum Act {
    Record,
    Retry(String),
    Permanent(String),
    Panic,
    /// Writes a row that breaks a deferred foreign key, so the commit fails.
    Deferred,
    /// Records an effect, tells `started`, waits on `release` on the first
    /// call only, then answers.
    HoldOnce {
        started: Arc<Notify>,
        release: Arc<Notify>,
        first: Arc<AtomicUsize>,
    },
    /// Records an effect, tells `started`, waits on `release`, then answers.
    Hold {
        started: Arc<Notify>,
        release: Arc<Notify>,
        then_retry: bool,
    },
}

struct TestHandler {
    kind: &'static str,
    max_age: Option<Duration>,
    act: Act,
    calls: Arc<AtomicUsize>,
}

impl ScheduledJobHandler for TestHandler {
    fn kind(&self) -> &'static str {
        self.kind
    }

    fn recovery(&self) -> Option<RecoveryPolicy> {
        self.max_age.map(|max_age| RecoveryPolicy { max_age })
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            match &self.act {
                Act::Retry(msg) => return Err(JobError::Retry(msg.clone())),
                Act::Permanent(msg) => return Err(JobError::Permanent(msg.clone())),
                Act::Panic => panic!("the handler for job {} panicked", job.id),
                Act::Deferred => {
                    sqlx::query("INSERT INTO deferred_effects (parent_id) VALUES ($1)")
                        .bind(job.id)
                        .execute(&mut *conn)
                        .await
                        .map_err(|err| JobError::Retry(err.to_string()))?;
                    return Ok(());
                }
                Act::Hold { then_retry, .. } if *then_retry => {
                    let Act::Hold {
                        started, release, ..
                    } = &self.act
                    else {
                        unreachable!()
                    };
                    started.notify_one();
                    release.notified().await;
                    return Err(JobError::Retry("held then fails".to_owned()));
                }
                Act::HoldOnce {
                    started,
                    release,
                    first,
                } if first.swap(1, Ordering::SeqCst) == 0 => {
                    started.notify_one();
                    release.notified().await;
                }
                Act::HoldOnce { .. } => {}
                _ => {}
            }
            sqlx::query("INSERT INTO job_effects (job_id, now_ms) VALUES ($1, $2)")
                .bind(job.id)
                .bind(ctx.now_ms)
                .execute(&mut *conn)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            if let Act::Hold {
                started, release, ..
            } = &self.act
            {
                started.notify_one();
                release.notified().await;
            }
            Ok(())
        })
    }
}

fn handler(
    kind: &'static str,
    max_age: Option<Duration>,
    act: Act,
) -> (Arc<dyn ScheduledJobHandler>, Arc<AtomicUsize>) {
    let calls = Arc::new(AtomicUsize::new(0));
    (
        Arc::new(TestHandler {
            kind,
            max_age,
            act,
            calls: Arc::clone(&calls),
        }),
        calls,
    )
}

fn registry(handlers: Vec<Arc<dyn ScheduledJobHandler>>) -> JobRegistry {
    handlers
        .into_iter()
        .fold(JobRegistry::new(), |reg, h| reg.register(h).unwrap())
}

async fn setup() -> TestDb {
    let db = TestDb::new().await;
    sqlx::raw_sql(
        "CREATE TABLE job_effects (job_id uuid NOT NULL, now_ms bigint NOT NULL); \
         CREATE TABLE deferred_parents (id uuid PRIMARY KEY); \
         CREATE TABLE deferred_effects (parent_id uuid NOT NULL \
             REFERENCES deferred_parents (id) DEFERRABLE INITIALLY DEFERRED);",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    db
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Harbor Freight Co')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn db_now_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Inserts a `failed` row whose creation and last failure are the given
/// seconds ago, as an older run of the sweeper would have left it.
async fn insert_failed(
    pool: &PgPool,
    org_id: Uuid,
    kind: &str,
    attempts: i32,
    last_error: Option<&str>,
    created_ago_secs: i64,
    updated_ago_secs: i64,
) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO scheduled_jobs \
             (id, org_id, kind, payload, status, run_at, attempts, last_error, created_at, updated_at) \
         VALUES ($1, $2, $3, '{}'::jsonb, 'failed', now(), $4, $5, \
                 now() - ($6 * interval '1 second'), now() - ($7 * interval '1 second'))",
    )
    .bind(id)
    .bind(org_id)
    .bind(kind)
    .bind(attempts)
    .bind(last_error)
    .bind(created_ago_secs)
    .bind(updated_ago_secs)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Inserts a due `pending` row with the given attempt count already used.
async fn insert_pending(pool: &PgPool, org_id: Uuid, kind: &str, attempts: i32) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, payload, status, run_at, attempts) \
         VALUES ($1, $2, $3, '{}'::jsonb, 'pending', now() - interval '1 second', $4)",
    )
    .bind(id)
    .bind(org_id)
    .bind(kind)
    .bind(attempts)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// `(status, attempts, last_error, updated_at_ms, created_at_ms)`.
async fn job_state(pool: &PgPool, id: Uuid) -> (String, i32, Option<String>, i64, i64) {
    sqlx::query_as(
        "SELECT status, attempts, last_error, \
                trunc(extract(epoch FROM updated_at) * 1000)::bigint, \
                trunc(extract(epoch FROM created_at) * 1000)::bigint \
         FROM scheduled_jobs WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn effects(pool: &PgPool, job_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM job_effects WHERE job_id = $1")
        .bind(job_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn recover(pool: &PgPool, registry: &JobRegistry) -> RunReport {
    let (_tx, rx) = watch::channel(false);
    recover_failed_jobs(pool, registry, &rx).await.unwrap()
}

async fn wait_for_calls(calls: &AtomicUsize, at_least: usize, what: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while calls.load(Ordering::SeqCst) < at_least {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}; calls = {}",
            calls.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A kind with a recovery policy runs its exhausted row again and completes
/// it; the same row under a kind without a policy is never touched.
#[tokio::test]
async fn a_policy_kind_recovers_and_a_plain_kind_is_untouched() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let covered = insert_failed(
        &db.pool,
        org_id,
        "test.covered",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let plain = insert_failed(
        &db.pool,
        org_id,
        "test.plain",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let (covered_handler, covered_calls) = handler("test.covered", Some(WEEK), Act::Record);
    let (plain_handler, plain_calls) = handler("test.plain", None, Act::Record);
    let reg = registry(vec![covered_handler, plain_handler]);

    let report = recover(&db.pool, &reg).await;

    assert_eq!(report.succeeded, 1);
    assert_eq!(job_state(&db.pool, covered).await.0, "completed");
    assert_eq!(effects(&db.pool, covered).await, 1);
    assert_eq!(covered_calls.load(Ordering::SeqCst), 1);
    let (status, attempts, _, _, _) = job_state(&db.pool, plain).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
    assert_eq!(effects(&db.pool, plain).await, 0);
    assert_eq!(plain_calls.load(Ordering::SeqCst), 0);
    db.finish().await;
}

/// The wait before a recovery run grows with how long the row has been
/// failing: checked just before and just after the limit at three spans.
#[tokio::test]
async fn the_wait_grows_with_how_long_the_row_has_been_failing() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let month = Duration::from_secs(30 * 24 * 60 * 60);
    let (rec_handler, calls) = handler("test.waiting", Some(month), Act::Record);
    let reg = registry(vec![rec_handler]);
    // (failing span, wait): a fresh failure waits 1 minute, 40 minutes of
    // failing waits 5 minutes, 5 hours waits 15 minutes.
    let mut not_yet = Vec::new();
    let mut due = Vec::new();
    for (failing_secs, wait_secs) in [(0_i64, 60_i64), (40 * 60, 5 * 60), (5 * 3600, 15 * 60)] {
        let before = insert_failed(
            &db.pool,
            org_id,
            "test.waiting",
            10,
            Some("boom"),
            failing_secs + wait_secs - 20,
            wait_secs - 20,
        )
        .await;
        let after = insert_failed(
            &db.pool,
            org_id,
            "test.waiting",
            10,
            Some("boom"),
            failing_secs + wait_secs + 20,
            wait_secs + 20,
        )
        .await;
        not_yet.push(before);
        due.push(after);
    }

    let report = recover(&db.pool, &reg).await;

    assert_eq!(report.succeeded, 3);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    for id in &due {
        assert_eq!(
            job_state(&db.pool, *id).await.0,
            "completed",
            "due row {id}"
        );
        assert_eq!(effects(&db.pool, *id).await, 1);
    }
    for id in &not_yet {
        let (status, attempts, _, _, _) = job_state(&db.pool, *id).await;
        assert_eq!(
            (status.as_str(), attempts),
            ("failed", 10),
            "early row {id}"
        );
        assert_eq!(effects(&db.pool, *id).await, 0);
    }
    db.finish().await;
}

/// A row an older server failed at attempt 1 for an unknown kind runs under
/// recovery; when that run fails retryable it stays `failed` at 10 attempts
/// with the new error, so it stays recoverable and runs again after its wait.
#[tokio::test]
async fn an_unknown_kind_row_recovers_and_survives_a_failed_run() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = insert_failed(
        &db.pool,
        org_id,
        "test.unknown",
        1,
        Some("unknown job kind: test.unknown"),
        10_800,
        10_800,
    )
    .await;
    let (retry_handler, retry_calls) = handler(
        "test.unknown",
        Some(WEEK),
        Act::Retry("still broken".to_owned()),
    );
    let reg = registry(vec![retry_handler]);

    let report = recover(&db.pool, &reg).await;

    assert_eq!((report.processed, report.failed), (1, 1));
    assert_eq!(retry_calls.load(Ordering::SeqCst), 1);
    let (status, attempts, last_error, _, _) = job_state(&db.pool, id).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
    assert_eq!(last_error.as_deref(), Some("still broken"));

    // Failing for about 3 hours now, so the next wait is the 15 minute cap;
    // 16 minutes since the last failure is past it.
    sqlx::query(
        "UPDATE scheduled_jobs SET updated_at = now() - interval '16 minutes' WHERE id = $1",
    )
    .bind(id)
    .execute(&db.pool)
    .await
    .unwrap();
    let (record_handler, record_calls) = handler("test.unknown", Some(WEEK), Act::Record);
    let reg = registry(vec![record_handler]);
    let report = recover(&db.pool, &reg).await;

    assert_eq!(report.succeeded, 1);
    assert_eq!(record_calls.load(Ordering::SeqCst), 1);
    assert_eq!(job_state(&db.pool, id).await.0, "completed");
    assert_eq!(effects(&db.pool, id).await, 1);
    db.finish().await;
}

/// A permanent failure is stored with the `permanent: ` prefix and never runs
/// again, including one at the sweeper's last try. A row without the prefix
/// whose handler answers permanent under recovery runs once, gains the
/// prefix, and then never runs again.
#[tokio::test]
async fn a_permanent_failure_carries_the_prefix_and_never_recovers() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    // The sweeper's tenth try answers permanent.
    let sweeper_row = insert_pending(&db.pool, org_id, "test.perm", 9).await;
    let (perm_handler, _perm_calls) =
        handler("test.perm", None, Act::Permanent("never".to_owned()));
    let sweeper_reg = registry(vec![perm_handler]);
    assert_eq!(
        run_due_job(&db.pool, &sweeper_reg).await.unwrap(),
        Some(JobOutcome::Failed)
    );
    let (status, attempts, last_error, _, _) = job_state(&db.pool, sweeper_row).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
    assert_eq!(last_error.as_deref(), Some("permanent: never"));

    // Even with a recovery policy on the kind, the prefixed row is left alone.
    let (record_handler, record_calls) = handler("test.perm", Some(WEEK), Act::Record);
    let reg = registry(vec![record_handler]);
    sqlx::query("UPDATE scheduled_jobs SET updated_at = now() - interval '2 hours' WHERE id = $1")
        .bind(sweeper_row)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = recover(&db.pool, &reg).await;
    assert_eq!(report.processed, 0);
    assert_eq!(record_calls.load(Ordering::SeqCst), 0);

    // A legacy row at 10 tries with no prefix: recovery runs it once.
    let legacy = insert_failed(
        &db.pool,
        org_id,
        "test.perm_late",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let (late_handler, late_calls) = handler(
        "test.perm_late",
        Some(WEEK),
        Act::Permanent("never again".to_owned()),
    );
    let reg = registry(vec![late_handler]);
    let report = recover(&db.pool, &reg).await;
    assert_eq!(report.failed, 1);
    assert_eq!(late_calls.load(Ordering::SeqCst), 1);
    let (status, attempts, last_error, _, _) = job_state(&db.pool, legacy).await;
    assert_eq!((status.as_str(), attempts), ("failed", 11));
    assert_eq!(last_error.as_deref(), Some("permanent: never again"));

    sqlx::query("UPDATE scheduled_jobs SET updated_at = now() - interval '2 hours' WHERE id = $1")
        .bind(legacy)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = recover(&db.pool, &reg).await;
    assert_eq!(report.processed, 0);
    assert_eq!(late_calls.load(Ordering::SeqCst), 1);
    db.finish().await;
}

/// A row older than its kind's `max_age` is not recovered.
#[tokio::test]
async fn a_row_older_than_max_age_is_not_recovered() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let day = 86_400_i64;
    let old = insert_failed(
        &db.pool,
        org_id,
        "test.ageing",
        10,
        Some("boom"),
        8 * day,
        8 * day,
    )
    .await;
    let fresh = insert_failed(
        &db.pool,
        org_id,
        "test.ageing",
        10,
        Some("boom"),
        6 * day,
        6 * day,
    )
    .await;
    let (rec_handler, calls) = handler("test.ageing", Some(WEEK), Act::Record);
    let reg = registry(vec![rec_handler]);

    let report = recover(&db.pool, &reg).await;

    assert_eq!(report.succeeded, 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(job_state(&db.pool, fresh).await.0, "completed");
    let (status, attempts, _, _, _) = job_state(&db.pool, old).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
    assert_eq!(effects(&db.pool, old).await, 0);
    db.finish().await;
}

/// A panicking handler and a failed commit each leave the row `failed` with
/// `updated_at` moved to when the run ended, and neither stops the next row
/// of the pass.
#[tokio::test]
async fn a_panic_and_a_failed_commit_stay_failed_and_the_pass_goes_on() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let panic_row = insert_failed(
        &db.pool,
        org_id,
        "test.panic",
        10,
        Some("boom"),
        10_800,
        10_800,
    )
    .await;
    let deferred_row = insert_failed(
        &db.pool,
        org_id,
        "test.deferred",
        10,
        Some("boom"),
        10_800,
        10_740,
    )
    .await;
    let fine_row = insert_failed(
        &db.pool,
        org_id,
        "test.fine",
        10,
        Some("boom"),
        10_800,
        10_680,
    )
    .await;
    let before_panic = job_state(&db.pool, panic_row).await.3;
    let before_deferred = job_state(&db.pool, deferred_row).await.3;
    let (panic_handler, _) = handler("test.panic", Some(WEEK), Act::Panic);
    let (deferred_handler, _) = handler("test.deferred", Some(WEEK), Act::Deferred);
    let (fine_handler, _) = handler("test.fine", Some(WEEK), Act::Record);
    let reg = registry(vec![panic_handler, deferred_handler, fine_handler]);
    let recover_start = db_now_ms(&db.pool).await;

    let report = recover(&db.pool, &reg).await;

    assert_eq!(
        (report.processed, report.succeeded, report.failed),
        (3, 1, 2)
    );
    for (id, before, needle) in [
        (panic_row, before_panic, "panicked"),
        (deferred_row, before_deferred, "transaction failed"),
    ] {
        let (status, attempts, last_error, updated_ms, _) = job_state(&db.pool, id).await;
        assert_eq!((status.as_str(), attempts), ("failed", 11), "row {id}");
        assert!(
            updated_ms > before + 3_600_000,
            "row {id} updated_at moved: {updated_ms} vs {before}"
        );
        assert!(
            updated_ms >= recover_start - 5_000,
            "row {id} updated_at is the run end: {updated_ms} vs start {recover_start}"
        );
        assert!(
            last_error.as_deref().unwrap_or_default().contains(needle),
            "row {id} error: {last_error:?}"
        );
    }
    assert_eq!(job_state(&db.pool, fine_row).await.0, "completed");
    assert_eq!(effects(&db.pool, fine_row).await, 1);
    db.finish().await;
}

async fn insert_bulk_failed(pool: &PgPool, org_id: Uuid, kind: &str, count: usize) {
    for index in 0..count {
        insert_failed(
            pool,
            org_id,
            kind,
            10,
            Some("boom"),
            600,
            600 + index as i64,
        )
        .await;
    }
}

/// A pass runs at most 100 rows; when that limit stopped a pass that had a
/// success, the loop starts the next pass at once instead of waiting out its
/// (here hour-long) poll.
#[tokio::test]
async fn a_full_pass_with_a_success_restarts_at_once() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    insert_bulk_failed(&db.pool, org_id, "test.bulk", 101).await;
    let (rec_handler, calls) = handler("test.bulk", Some(WEEK), Act::Record);
    let reg = Arc::new(registry(vec![rec_handler]));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_recovery_every(
        db.pool.clone(),
        reg,
        Arc::new(Notify::new()),
        Duration::from_secs(3600),
        shutdown_rx,
    ));
    wait_for_calls(&calls, 101, "the restarted pass to finish the backlog").await;
    // The last call is counted before its transaction commits; the loop has ended after this.
    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .unwrap()
        .unwrap();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM job_effects")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(total, 101);
    db.finish().await;
}

/// When every row of a full pass failed, the loop does not restart at once:
/// the 101st row waits for the next poll.
#[tokio::test]
async fn a_full_pass_without_a_success_waits_for_the_poll() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    insert_bulk_failed(&db.pool, org_id, "test.bulkfail", 101).await;
    let (fail_handler, calls) = handler(
        "test.bulkfail",
        Some(WEEK),
        Act::Retry("still broken".to_owned()),
    );
    let reg = Arc::new(registry(vec![fail_handler]));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_recovery_every(
        db.pool.clone(),
        reg,
        Arc::new(Notify::new()),
        Duration::from_secs(3600),
        shutdown_rx,
    ));
    wait_for_calls(&calls, 100, "the full failing pass").await;
    // An immediate restart would run the 101st row within milliseconds.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(calls.load(Ordering::SeqCst), 100);
    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .unwrap()
        .unwrap();
    db.finish().await;
}

/// Once shutdown is set mid-pass, no further row is started.
#[tokio::test]
async fn shutdown_stops_a_pass_before_the_next_row() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let first = insert_failed(
        &db.pool,
        org_id,
        "test.hold",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let second = insert_failed(
        &db.pool,
        org_id,
        "test.hold",
        10,
        Some("boom"),
        7_200,
        7_140,
    )
    .await;
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (hold_handler, calls) = handler(
        "test.hold",
        Some(WEEK),
        Act::Hold {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            then_retry: false,
        },
    );
    let reg = Arc::new(registry(vec![hold_handler]));
    let (pool, shutdown_tx) = (db.pool.clone(), watch::channel(false));
    let handle = tokio::spawn({
        let rx = shutdown_tx.1.clone();
        async move { recover_failed_jobs(&pool, &reg, &rx).await }
    });
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    shutdown_tx.0.send(true).unwrap();
    release.notify_one();
    let report = tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(job_state(&db.pool, first).await.0, "completed");
    let (status, attempts, _, _, _) = job_state(&db.pool, second).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
    assert_eq!(effects(&db.pool, second).await, 0);
    db.finish().await;
}

/// Two passes at once run one row once: the second claim skips the locked row.
#[tokio::test]
async fn two_passes_at_once_run_one_row_once() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = insert_failed(
        &db.pool,
        org_id,
        "test.hold",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (hold_handler, calls) = handler(
        "test.hold",
        Some(WEEK),
        Act::Hold {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            then_retry: false,
        },
    );
    let reg = Arc::new(registry(vec![hold_handler]));
    let (_tx1, rx1) = watch::channel(false);
    let first_pass = tokio::spawn({
        let (pool, reg) = (db.pool.clone(), Arc::clone(&reg));
        async move { recover_failed_jobs(&pool, &reg, &rx1).await }
    });
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    let (_tx2, rx2) = watch::channel(false);
    let second = tokio::time::timeout(
        Duration::from_secs(10),
        recover_failed_jobs(&db.pool, &reg, &rx2),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(second.processed, 0);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    release.notify_one();
    let first = tokio::time::timeout(Duration::from_secs(10), first_pass)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(first.succeeded, 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(job_state(&db.pool, id).await.0, "completed");
    assert_eq!(effects(&db.pool, id).await, 1);
    db.finish().await;
}

/// A row that fails recovery stays `failed`, never `pending`, and a due
/// pending job of another org runs through the sweeper while a recovery
/// handler is held.
#[tokio::test]
async fn recovery_failures_stay_failed_and_pending_jobs_still_run() {
    let db = setup().await;
    let org_a = org(&db.pool).await;
    let org_b = org(&db.pool).await;
    let held_row =
        insert_failed(&db.pool, org_a, "test.held", 10, Some("boom"), 7_200, 7_200).await;
    let pending_row = insert_pending(&db.pool, org_b, "test.other", 0).await;
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (held_handler, held_calls) = handler(
        "test.held",
        Some(WEEK),
        Act::Hold {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            then_retry: true,
        },
    );
    let (other_handler, other_calls) = handler("test.other", None, Act::Record);
    let reg = Arc::new(registry(vec![held_handler, other_handler]));
    let (_tx, rx) = watch::channel(false);
    let pass = tokio::spawn({
        let (pool, reg) = (db.pool.clone(), Arc::clone(&reg));
        async move { recover_failed_jobs(&pool, &reg, &rx).await }
    });
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Succeeded)
    );
    assert_eq!(other_calls.load(Ordering::SeqCst), 1);
    assert_eq!(job_state(&db.pool, pending_row).await.0, "completed");
    release.notify_one();
    let report = tokio::time::timeout(Duration::from_secs(10), pass)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(report.failed, 1);
    assert_eq!(held_calls.load(Ordering::SeqCst), 1);
    let (status, attempts, last_error, _, _) = job_state(&db.pool, held_row).await;
    assert_eq!((status.as_str(), attempts), ("failed", 11));
    assert_eq!(last_error.as_deref(), Some("held then fails"));
    assert_eq!(effects(&db.pool, held_row).await, 0);
    db.finish().await;
}

/// A row the pass listed but that someone else finished before the pass
/// reaches it does not run: the claim rechecks that the row is still a due,
/// recoverable `failed` row. A row completed meanwhile fails that check, and
/// so does a row that failed again meanwhile, which is no longer due.
#[tokio::test]
async fn a_row_finished_by_someone_else_before_its_turn_does_not_run() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let held = insert_failed(
        &db.pool,
        org_id,
        "test.race",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let completed = insert_failed(
        &db.pool,
        org_id,
        "test.race",
        10,
        Some("boom"),
        7_200,
        7_140,
    )
    .await;
    let refailed = insert_failed(
        &db.pool,
        org_id,
        "test.race",
        10,
        Some("boom"),
        7_200,
        7_080,
    )
    .await;
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (hold_handler, calls) = handler(
        "test.race",
        Some(WEEK),
        Act::HoldOnce {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            first: Arc::new(AtomicUsize::new(0)),
        },
    );
    let reg = Arc::new(registry(vec![hold_handler]));
    let (_tx, rx) = watch::channel(false);
    let pass = tokio::spawn({
        let (pool, reg) = (db.pool.clone(), Arc::clone(&reg));
        async move { recover_failed_jobs(&pool, &reg, &rx).await }
    });
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();

    // While the pass is held on the first row, someone else completes the
    // second row and fails the third again, which makes the third not due.
    sqlx::query(
        "UPDATE scheduled_jobs SET status = 'completed', completed_at = now() WHERE id = $1",
    )
    .bind(completed)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE scheduled_jobs SET updated_at = now() WHERE id = $1")
        .bind(refailed)
        .execute(&db.pool)
        .await
        .unwrap();

    release.notify_one();
    let report = tokio::time::timeout(Duration::from_secs(10), pass)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(job_state(&db.pool, held).await.0, "completed");
    assert_eq!(job_state(&db.pool, completed).await.0, "completed");
    let (status, attempts, _, _, _) = job_state(&db.pool, refailed).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
    assert_eq!(effects(&db.pool, completed).await, 0);
    assert_eq!(effects(&db.pool, refailed).await, 0);
    db.finish().await;
}
