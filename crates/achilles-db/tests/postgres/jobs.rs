//! Scheduled jobs (W3-0a): claim, exactly-once commit, restart, retry, dedupe, org-scoped runs.

use std::sync::Arc;
use std::time::Duration;

use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobOutcome, JobRegistry, NewScheduledJob, RunReport,
    ScheduledJobHandler, cancel_job, prune_finished_jobs, run_due_job, run_due_jobs_for_org,
    run_sweeper_every, schedule_job,
};
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::pg::TestDb;

/// What a handler does when it runs.
#[derive(Clone)]
enum Act {
    /// Records one effect row in the job's transaction.
    Record,
    /// Like `Record`, with no practical time limit (`Duration::MAX`).
    RecordWithoutLimit,
    /// Records an effect, tells `started`, then waits on `release` before returning.
    Hold {
        started: Arc<Notify>,
        release: Arc<Notify>,
    },
    Retry,
    /// Sleeps 1.5 s, longer than the first 1 s backoff, then asks for a retry.
    SlowRetry,
    /// Never finishes, without running SQL. Its handler has a 1 s time limit.
    Hang,
    /// Runs a 10 s statement and returns its error. Its handler has a 1 s time limit.
    HangInSql,
    /// Waits 1.5 s, then starts a 5 s statement, so the run is dropped at 2 s while the statement
    /// runs, and the database cancels it at 2.5 s. Its handler has a 1 s time limit.
    DroppedInSql,
    /// Runs a `SELECT ... FOR UPDATE` on `lock_targets` row 1, which another connection holds in an
    /// open transaction. Its handler has a 4 s time limit, so its lock wait ends at 2 s.
    LockHeldRow,
    Permanent,
    /// Records an effect and schedules the same dedupe key again, 60 s after `ctx.now_ms`.
    Reschedule,
    /// Runs a failing statement, ignores its error and returns Ok (a buggy handler).
    SwallowError,
    /// Panics inside the handler.
    Panic,
    /// Tells `started`, waits on `release`, then panics.
    HoldThenPanic {
        started: Arc<Notify>,
        release: Arc<Notify>,
    },
    /// Writes a row that breaks a deferred foreign key, so the job's commit fails.
    DeferredViolation,
}

struct TestHandler {
    kind: &'static str,
    act: Act,
}

impl ScheduledJobHandler for TestHandler {
    fn kind(&self) -> &'static str {
        self.kind
    }

    fn timeout(&self) -> Duration {
        match self.act {
            Act::Hang | Act::HangInSql | Act::DroppedInSql => Duration::from_secs(1),
            Act::LockHeldRow => Duration::from_secs(4),
            Act::RecordWithoutLimit => Duration::MAX,
            _ => Duration::from_secs(30),
        }
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            match &self.act {
                Act::SwallowError => {
                    let _ = sqlx::query("SELECT 1 / 0").execute(&mut *conn).await;
                    return Ok(());
                }
                Act::Panic => panic!("the handler for job {} panicked", job.id),
                Act::HoldThenPanic { started, release } => {
                    started.notify_one();
                    release.notified().await;
                    panic!("the handler for job {} panicked", job.id);
                }
                Act::DeferredViolation => {
                    sqlx::query("INSERT INTO deferred_effects (parent_id) VALUES ($1)")
                        .bind(job.id)
                        .execute(&mut *conn)
                        .await
                        .map_err(|e| JobError::Retry(e.to_string()))?;
                    return Ok(());
                }
                Act::Retry => return Err(JobError::Retry("try later".to_owned())),
                Act::Hang => std::future::pending::<()>().await,
                Act::DroppedInSql => {
                    tokio::time::sleep(Duration::from_millis(1_500)).await;
                    sqlx::query("SELECT pg_sleep(5)")
                        .execute(&mut *conn)
                        .await
                        .map_err(|e| JobError::Retry(e.to_string()))?;
                    return Ok(());
                }
                Act::HangInSql => {
                    sqlx::query("SELECT pg_sleep(10)")
                        .execute(&mut *conn)
                        .await
                        .map_err(|e| JobError::Retry(e.to_string()))?;
                    return Ok(());
                }
                Act::LockHeldRow => {
                    sqlx::query("SELECT note FROM lock_targets WHERE id = 1 FOR UPDATE")
                        .execute(&mut *conn)
                        .await
                        .map_err(|e| JobError::Retry(e.to_string()))?;
                    return Ok(());
                }
                Act::SlowRetry => {
                    tokio::time::sleep(Duration::from_millis(1_500)).await;
                    return Err(JobError::Retry("try later".to_owned()));
                }
                Act::Permanent => return Err(JobError::Permanent("never".to_owned())),
                _ => {}
            }
            sqlx::query("INSERT INTO job_effects (job_id, now_ms) VALUES ($1, $2)")
                .bind(job.id)
                .bind(ctx.now_ms)
                .execute(&mut *conn)
                .await
                .map_err(|e| JobError::Retry(e.to_string()))?;
            match &self.act {
                Act::Hold { started, release } => {
                    started.notify_one();
                    release.notified().await;
                }
                Act::Reschedule => {
                    let next = NewScheduledJob {
                        id: Uuid::now_v7(),
                        org_id: job.org_id,
                        kind: job.kind.clone(),
                        run_at_ms: ctx.now_ms + 60_000,
                        payload: job.payload.clone(),
                        dedupe_key: job.dedupe_key.clone(),
                    };
                    schedule_job(conn, &next)
                        .await
                        .map_err(|e| JobError::Permanent(e.to_string()))?;
                }
                _ => {}
            }
            Ok(())
        })
    }
}

fn registry(handlers: Vec<(&'static str, Act)>) -> JobRegistry {
    handlers
        .into_iter()
        .fold(JobRegistry::new(), |reg, (kind, act)| {
            reg.register(Arc::new(TestHandler { kind, act })).unwrap()
        })
}

fn record() -> JobRegistry {
    registry(vec![
        ("test.record", Act::Record),
        ("test.other", Act::Record),
    ])
}

async fn setup() -> TestDb {
    let db = TestDb::new().await;
    sqlx::query("CREATE TABLE job_effects (job_id uuid NOT NULL, now_ms bigint NOT NULL)")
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

/// Schedules a job of `kind` for `org_id`, `offset_ms` from the database's now.
async fn schedule(
    pool: &PgPool,
    org_id: Uuid,
    kind: &str,
    offset_ms: i64,
    key: Option<&str>,
) -> Uuid {
    let run_at_ms = db_now_ms(pool).await + offset_ms;
    let mut conn = pool.acquire().await.unwrap();
    schedule_job(
        &mut conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: kind.to_owned(),
            run_at_ms,
            payload: json!({ "note": "standup" }),
            dedupe_key: key.map(str::to_owned),
        },
    )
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

/// `run_at - updated_at` in seconds. `run_at` is the backoff after `clock_timestamp()` at the write
/// and `updated_at` is the `now()` of the same transaction. That is the claim's transaction, so the
/// handler's run time counts too, except after a panic or a lost commit, which a new transaction
/// records. A pause after the write does not change it.
async fn retry_delay_secs(pool: &PgPool, id: Uuid) -> f64 {
    sqlx::query_scalar(
        "SELECT extract(epoch FROM run_at - updated_at)::float8 FROM scheduled_jobs WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// `(status, attempts, last_error is set, run_at - now() in seconds)`.
async fn job_state(pool: &PgPool, id: Uuid) -> (String, i32, bool, f64) {
    sqlx::query_as(
        "SELECT status, attempts, last_error IS NOT NULL, extract(epoch FROM run_at - now())::float8 \
         FROM scheduled_jobs WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_due_job_runs_once_and_is_completed() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = schedule(&db.pool, org_id, "test.record", -1_000, None).await;
    let later = schedule(&db.pool, org_id, "test.record", 60_000, None).await;

    assert_eq!(
        run_due_job(&db.pool, &record()).await.unwrap(),
        Some(JobOutcome::Succeeded)
    );
    assert_eq!(run_due_job(&db.pool, &record()).await.unwrap(), None);

    assert_eq!(effects(&db.pool, id).await, 1);
    assert_eq!(job_state(&db.pool, id).await.0, "completed");
    assert_eq!(effects(&db.pool, later).await, 0);
    assert_eq!(job_state(&db.pool, later).await.0, "pending");
    db.finish().await;
}

#[tokio::test]
async fn concurrent_sweepers_never_run_one_job_twice() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    for _ in 0..40 {
        schedule(&db.pool, org_id, "test.record", -1_000, None).await;
    }
    let reg = Arc::new(record());
    let mut tasks = Vec::new();
    for _ in 0..4 {
        let (pool, reg) = (db.pool.clone(), Arc::clone(&reg));
        tasks.push(tokio::spawn(async move {
            while run_due_job(&pool, &reg).await.unwrap().is_some() {}
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    let (rows, distinct): (i64, i64) =
        sqlx::query_as("SELECT count(*), count(DISTINCT job_id) FROM job_effects")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!((rows, distinct), (40, 40));
    db.finish().await;
}

#[tokio::test]
async fn a_job_cut_off_before_commit_runs_once_after_a_restart_and_never_again() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = schedule(&db.pool, org_id, "test.record", -1_000, None).await;
    let options = (*db.pool.connect_options()).clone();

    // First process: the handler writes its effect, then the process dies before the commit.
    let first = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.clone().application_name("first_process"))
        .await
        .unwrap();
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let held = registry(vec![(
        "test.record",
        Act::Hold {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
        },
    )]);
    let (_stop, shutdown) = watch::channel(false);
    let sweeper = tokio::spawn(run_sweeper_every(
        first.clone(),
        Arc::new(held),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        Duration::from_millis(50),
        shutdown,
    ));
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    sweeper.abort();
    let _ = sweeper.await;
    // The run outlives the aborted sweeper in its own task, holding a connection until the
    // handler's 30 s limit. A process that dies takes that task with it: the server drops its
    // connections and rolls the transaction back. So end those connections (the 5 s argument waits
    // until each backend has exited), close the pool so the orphaned task cannot record anything on
    // a new connection, then release the orphaned handler: its commit fails on the dead connection,
    // and the pool finishes closing at once instead of after 30 s.
    let ended: Option<bool> = sqlx::query_scalar(
        "SELECT bool_and(pg_terminate_backend(pid, 5000)) FROM pg_stat_activity \
         WHERE datname = current_database() AND application_name = 'first_process'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(ended, Some(true), "the first process's connections end");
    let closing = tokio::spawn({
        let first = first.clone();
        async move { first.close().await }
    });
    while !first.is_closed() {
        tokio::task::yield_now().await;
    }
    release.notify_one();
    closing.await.unwrap();

    // Second process: the job is pending again and runs exactly once.
    let second = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.clone())
        .await
        .unwrap();
    let mut outcome = None;
    for _ in 0..100 {
        outcome = run_due_job(&second, &record()).await.unwrap();
        if outcome.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(outcome, Some(JobOutcome::Succeeded));
    second.close().await;

    // Third process: the committed job never runs again.
    let third = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options)
        .await
        .unwrap();
    assert_eq!(run_due_job(&third, &record()).await.unwrap(), None);
    third.close().await;

    assert_eq!(effects(&db.pool, id).await, 1);
    assert_eq!(job_state(&db.pool, id).await.0, "completed");
    db.finish().await;
}

#[tokio::test]
async fn a_retryable_error_backs_off_and_fails_at_ten_attempts() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = schedule(&db.pool, org_id, "test.retry", -1_000, None).await;
    let reg = registry(vec![("test.retry", Act::Retry)]);

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Retried)
    );
    let (status, attempts, has_error, wait) = job_state(&db.pool, id).await;
    assert_eq!((status.as_str(), attempts, has_error), ("pending", 1, true));
    // More than 1 s from the claim, and at most 1 s from any moment after the write, however slow
    // the machine.
    let delay_secs = retry_delay_secs(&db.pool, id).await;
    assert!(
        delay_secs > 1.0 && wait <= 1.0,
        "first retry waits 1 s, got {delay_secs} s stored and {wait} s left"
    );

    sqlx::query("UPDATE scheduled_jobs SET attempts = 9, run_at = now() - interval '1 second' WHERE id = $1")
        .bind(id)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Failed)
    );
    let (status, attempts, _, _) = job_state(&db.pool, id).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
    db.finish().await;
}

#[tokio::test]
async fn a_retry_waits_its_backoff_from_when_the_handler_finished() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let job = schedule(&db.pool, org_id, "test.slow", -1_000, None).await;
    let reg = registry(vec![("test.slow", Act::SlowRetry)]);

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Retried)
    );
    let (status, attempts, _, _) = job_state(&db.pool, job).await;
    assert_eq!((status.as_str(), attempts), ("pending", 1));
    // The stored pair reads run time plus backoff: the 1.5 s sleep plus 1 s, or more on a slow
    // machine. Measured from the claim it would read 1 s, and with no backoff about 1.5 s.
    let delay_secs = retry_delay_secs(&db.pool, job).await;
    assert!(delay_secs > 2.4, "the retry delay is {delay_secs} s");
    // The retry is due about a second after the write; a loaded machine can pass that before the
    // next claim, so hold it back before expecting no due job.
    sqlx::query("UPDATE scheduled_jobs SET run_at = now() + interval '1 hour' WHERE id = $1")
        .bind(job)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(run_due_job(&db.pool, &reg).await.unwrap(), None);
    db.finish().await;
}

#[tokio::test]
async fn a_handler_without_a_practical_time_limit_still_runs() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let job = schedule(&db.pool, org_id, "test.unlimited", -1_000, None).await;
    let reg = registry(vec![("test.unlimited", Act::RecordWithoutLimit)]);

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Succeeded)
    );
    assert_eq!(effects(&db.pool, job).await, 1);
    db.finish().await;
}

async fn last_error(pool: &PgPool, id: Uuid) -> String {
    sqlx::query_scalar("SELECT coalesce(last_error, '') FROM scheduled_jobs WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A handler past its time limit is retried with backoff while its claim is still held, whether it
/// waits outside the database or inside a statement.
#[tokio::test]
async fn a_handler_past_its_time_limit_is_retried_with_backoff() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let outside = schedule(&db.pool, org_id, "test.hang", -2_000, None).await;
    let inside = schedule(&db.pool, org_id, "test.hang_sql", -1_000, None).await;
    let dropped = schedule(&db.pool, org_id, "test.dropped_sql", -500, None).await;
    let reg = registry(vec![
        ("test.hang", Act::Hang),
        ("test.hang_sql", Act::HangInSql),
        ("test.dropped_sql", Act::DroppedInSql),
    ]);

    // The stored delay is at least the run time plus the 1 s backoff. The run times are 2 s (time
    // limit plus drop grace), 1 s (statement timeout) and 2.5 s (sleep plus statement timeout).
    // Each bound sits 0.1 s under the sum, so a missing backoff falls 0.9 s short of it.
    for (job, min_delay_secs) in [(outside, 2.9), (inside, 1.9), (dropped, 3.4)] {
        let started = std::time::Instant::now();
        assert_eq!(
            run_due_job(&db.pool, &reg).await.unwrap(),
            Some(JobOutcome::Retried)
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        let (status, attempts, _, _) = job_state(&db.pool, job).await;
        assert_eq!((status.as_str(), attempts), ("pending", 1));
        let delay_secs = retry_delay_secs(&db.pool, job).await;
        assert!(
            delay_secs > min_delay_secs,
            "the retry delay is {delay_secs} s"
        );
    }
    // Recorded on the claim, not after losing it, so the message is the handler's own.
    let error = last_error(&db.pool, outside).await;
    assert!(error.contains("did not finish within 1s"), "{error}");
    let error = last_error(&db.pool, inside).await;
    assert!(error.contains("statement timeout"), "{error}");
    let error = last_error(&db.pool, dropped).await;
    assert!(error.contains("did not finish within 1s"), "{error}");
    db.finish().await;
}

/// A handler blocked on a row lock fails within its own limit: the transaction's `lock_timeout`
/// makes PostgreSQL end the wait before the run's Tokio deadline.
#[tokio::test]
async fn a_handler_blocked_on_a_row_lock_fails_within_its_timeout() {
    let db = setup().await;
    sqlx::query("CREATE TABLE lock_targets (id int PRIMARY KEY, note text NOT NULL)")
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO lock_targets (id, note) VALUES (1, 'held')")
        .execute(&db.pool)
        .await
        .unwrap();
    let org_id = org(&db.pool).await;
    let id = schedule(&db.pool, org_id, "test.lock_held", -1_000, None).await;

    // The holder keeps its lock until after the assertions: releasing it early could let the
    // handler succeed and make the test pass by accident.
    let mut holder = db.pool.begin().await.unwrap();
    sqlx::query("SELECT note FROM lock_targets WHERE id = 1 FOR UPDATE")
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let started = std::time::Instant::now();
    assert_eq!(
        run_due_job(
            &db.pool,
            &registry(vec![("test.lock_held", Act::LockHeldRow)])
        )
        .await
        .unwrap(),
        Some(JobOutcome::Retried)
    );
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "the lock wait must end before the handler's own 4 s limit"
    );
    let (status, attempts, _, _) = job_state(&db.pool, id).await;
    assert_eq!((status.as_str(), attempts), ("pending", 1));
    let error = last_error(&db.pool, id).await;
    assert!(error.contains("lock timeout"), "{error}");
    holder.commit().await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_handler_that_swallows_an_sql_error_is_retried_and_does_not_block_other_orgs() {
    let db = setup().await;
    let (a, b) = (org(&db.pool).await, org(&db.pool).await);
    let poison = schedule(&db.pool, a, "test.poison", -2_000, None).await;
    let fine = schedule(&db.pool, b, "test.record", -1_000, None).await;
    let reg = registry(vec![
        ("test.poison", Act::SwallowError),
        ("test.record", Act::Record),
    ]);

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Retried)
    );
    let (status, attempts, has_error, _) = job_state(&db.pool, poison).await;
    assert_eq!((status.as_str(), attempts, has_error), ("pending", 1, true));
    assert!(retry_delay_secs(&db.pool, poison).await > 1.0);
    // `fine` was due before the retry is, so the next claim takes it even when both are due.

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Succeeded)
    );
    assert_eq!(effects(&db.pool, fine).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn a_panicking_handler_records_an_attempt_and_the_sweeper_runs_the_next_org() {
    let db = setup().await;
    let (a, b) = (org(&db.pool).await, org(&db.pool).await);
    let poison = schedule(&db.pool, a, "test.poison", -2_000, None).await;
    let fine = schedule(&db.pool, b, "test.record", -1_000, None).await;
    let reg = registry(vec![
        ("test.poison", Act::Panic),
        ("test.record", Act::Record),
    ]);
    let (stop, shutdown) = watch::channel(false);
    let sweeper = tokio::spawn(run_sweeper_every(
        db.pool.clone(),
        Arc::new(reg),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        Duration::from_millis(50),
        shutdown,
    ));

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while effects(&db.pool, fine).await == 0 {
        assert!(!sweeper.is_finished(), "the sweeper task ended");
        assert!(
            std::time::Instant::now() < deadline,
            "org B's job never ran"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    stop.send(true).unwrap();
    sweeper.await.unwrap();

    // The 1 s backoff may already have let the sweeper run the poison job a second time.
    let (status, attempts, has_error, _) = job_state(&db.pool, poison).await;
    assert_eq!(status, "pending");
    assert!(attempts >= 1, "the panic recorded no attempt");
    assert!(has_error);
    db.finish().await;
}

#[tokio::test]
async fn a_job_that_fails_after_its_caller_is_dropped_still_records_an_attempt() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let poison = schedule(&db.pool, org_id, "test.poison", -1_000, None).await;
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let reg = registry(vec![(
        "test.poison",
        Act::HoldThenPanic {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
        },
    )]);
    let pool = db.pool.clone();
    let caller = tokio::spawn(async move { run_due_job(&pool, &reg).await });
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();

    // The sweeper or a request is dropped while the job runs; the job then fails.
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    release.notify_one();

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let (status, attempts, has_error, _) = job_state(&db.pool, poison).await;
        if attempts == 1 {
            assert_eq!((status.as_str(), has_error), ("pending", true));
            assert!(retry_delay_secs(&db.pool, poison).await > 1.0);
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the failed run recorded no attempt"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    db.finish().await;
}

#[tokio::test]
async fn a_job_whose_commit_fails_records_an_attempt_and_does_not_block_other_orgs() {
    let db = setup().await;
    sqlx::raw_sql(
        "CREATE TABLE deferred_parents (id uuid PRIMARY KEY); \
         CREATE TABLE deferred_effects (parent_id uuid NOT NULL \
             REFERENCES deferred_parents (id) DEFERRABLE INITIALLY DEFERRED);",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let (a, b) = (org(&db.pool).await, org(&db.pool).await);
    let poison = schedule(&db.pool, a, "test.poison", -2_000, None).await;
    let fine = schedule(&db.pool, b, "test.record", -1_000, None).await;
    let reg = registry(vec![
        ("test.poison", Act::DeferredViolation),
        ("test.record", Act::Record),
    ]);

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Retried)
    );
    let (status, attempts, has_error, _) = job_state(&db.pool, poison).await;
    assert_eq!((status.as_str(), attempts, has_error), ("pending", 1, true));
    assert!(retry_delay_secs(&db.pool, poison).await > 1.0);
    // `fine` was due before the retry is, so the next claim takes it even when both are due.

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Succeeded)
    );
    assert_eq!(effects(&db.pool, fine).await, 1);

    // At the last attempt a lost commit fails the job instead of retrying it.
    sqlx::query("UPDATE scheduled_jobs SET attempts = 9, run_at = now() WHERE id = $1")
        .bind(poison)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Failed)
    );
    let (status, attempts, has_error, _) = job_state(&db.pool, poison).await;
    assert_eq!((status.as_str(), attempts, has_error), ("failed", 10, true));
    let leaked: i64 = sqlx::query_scalar("SELECT count(*) FROM deferred_effects")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(leaked, 0);
    db.finish().await;
}

#[tokio::test]
async fn a_permanent_error_or_an_unknown_kind_fails_at_once() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let permanent = schedule(&db.pool, org_id, "test.permanent", -2_000, None).await;
    let unknown = schedule(&db.pool, org_id, "test.unregistered", -1_000, None).await;
    let reg = registry(vec![("test.permanent", Act::Permanent)]);

    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Failed)
    );
    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Failed)
    );
    assert_eq!(run_due_job(&db.pool, &reg).await.unwrap(), None);
    for id in [permanent, unknown] {
        let (status, attempts, has_error, _) = job_state(&db.pool, id).await;
        assert_eq!((status.as_str(), attempts, has_error), ("failed", 1, true));
    }
    db.finish().await;
}

#[tokio::test]
async fn a_dedupe_key_replaces_the_pending_job_and_a_handler_may_reschedule_it() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let first = schedule(&db.pool, org_id, "test.remind", 30_000, Some("event:1")).await;
    let second = schedule(&db.pool, org_id, "test.remind", -1_000, Some("event:1")).await;
    assert_eq!(first, second, "the pending row is updated, not duplicated");

    let reg = registry(vec![("test.remind", Act::Reschedule)]);
    assert_eq!(
        run_due_job(&db.pool, &reg).await.unwrap(),
        Some(JobOutcome::Succeeded)
    );

    let rows: Vec<(String, f64)> = sqlx::query_as(
        "SELECT status, extract(epoch FROM run_at - now())::float8 FROM scheduled_jobs \
         WHERE org_id = $1 AND dedupe_key = 'event:1' ORDER BY created_at",
    )
    .bind(org_id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert_eq!(rows[0].0, "completed");
    assert_eq!(rows[1].0, "pending");
    assert!((55.0..=65.0).contains(&rows[1].1), "{rows:?}");

    let mut conn = db.pool.acquire().await.unwrap();
    assert!(
        cancel_job(&mut conn, org_id, "test.remind", "event:1")
            .await
            .unwrap()
    );
    assert!(
        !cancel_job(&mut conn, org_id, "test.remind", "event:1")
            .await
            .unwrap()
    );
    drop(conn);
    assert_eq!(run_due_job(&db.pool, &reg).await.unwrap(), None);
    db.finish().await;
}

#[tokio::test]
async fn an_org_run_touches_only_that_org_and_honours_advance_and_kind() {
    let db = setup().await;
    let (a, b) = (org(&db.pool).await, org(&db.pool).await);
    let a_due = schedule(&db.pool, a, "test.record", -1_000, None).await;
    let a_later = schedule(&db.pool, a, "test.record", 120_000, None).await;
    let a_other = schedule(&db.pool, a, "test.other", 120_000, None).await;
    let b_due = schedule(&db.pool, b, "test.record", -1_000, None).await;
    let reg = record();

    let report = run_due_jobs_for_org(&db.pool, &reg, a, None, 0, 100)
        .await
        .unwrap();
    assert_eq!(
        report,
        RunReport {
            processed: 1,
            succeeded: 1,
            failed: 0,
            retried: 0
        }
    );
    assert_eq!(effects(&db.pool, a_due).await, 1);

    let before = db_now_ms(&db.pool).await;
    let report = run_due_jobs_for_org(&db.pool, &reg, a, Some("test.record"), 180, 100)
        .await
        .unwrap();
    assert_eq!(report.processed, 1);
    let seen: i64 = sqlx::query_scalar("SELECT now_ms FROM job_effects WHERE job_id = $1")
        .bind(a_later)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert!(
        seen >= before + 180_000,
        "ctx.now_ms {seen} is the advanced clock"
    );
    assert_eq!(
        job_state(&db.pool, a_other).await.0,
        "pending",
        "kind filter"
    );

    assert_eq!(
        job_state(&db.pool, b_due).await.0,
        "pending",
        "org B untouched"
    );
    assert_eq!(effects(&db.pool, b_due).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn an_org_run_waits_for_a_job_the_sweeper_holds_instead_of_skipping_it() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = schedule(&db.pool, org_id, "test.record", -1_000, None).await;
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let held = registry(vec![(
        "test.record",
        Act::Hold {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
        },
    )]);
    let pool = db.pool.clone();
    let sweeper = tokio::spawn(async move { run_due_job(&pool, &held).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();

    let pool = db.pool.clone();
    let mut org_run =
        tokio::spawn(
            async move { run_due_jobs_for_org(&pool, &record(), org_id, None, 0, 100).await },
        );
    assert!(
        tokio::time::timeout(Duration::from_millis(300), &mut org_run)
            .await
            .is_err(),
        "the org run returned while the sweeper still held the job"
    );
    release.notify_one();
    assert_eq!(sweeper.await.unwrap(), Some(JobOutcome::Succeeded));
    let report = org_run.await.unwrap().unwrap();
    assert_eq!(report.processed, 0);
    assert_eq!(effects(&db.pool, id).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn an_org_run_retries_a_job_once_per_call_from_the_advanced_clock() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = schedule(&db.pool, org_id, "test.retry", 3_600_000, None).await;
    let reg = registry(vec![("test.retry", Act::Retry)]);

    let report = run_due_jobs_for_org(&db.pool, &reg, org_id, None, 3_660, 100)
        .await
        .unwrap();
    assert_eq!(
        report,
        RunReport {
            processed: 1,
            succeeded: 0,
            failed: 0,
            retried: 1
        }
    );
    let (status, attempts, _, wait) = job_state(&db.pool, id).await;
    assert_eq!((status.as_str(), attempts), ("pending", 1));
    // The retry waits 1 s on the advanced clock, so it stays an hour out for the sweeper.
    assert!(
        (3_655.0..=3_670.0).contains(&wait),
        "run_at is {wait} s away"
    );
    db.finish().await;
}

#[tokio::test]
async fn cancel_job_skips_a_job_a_runner_holds_instead_of_waiting() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let id = schedule(&db.pool, org_id, "test.record", -1_000, Some("call:7")).await;
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let held = registry(vec![(
        "test.record",
        Act::Hold {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
        },
    )]);
    let pool = db.pool.clone();
    let runner = tokio::spawn(async move { run_due_job(&pool, &held).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();

    let mut conn = db.pool.acquire().await.unwrap();
    let cancelled = tokio::time::timeout(
        Duration::from_secs(2),
        cancel_job(&mut conn, org_id, "test.record", "call:7"),
    )
    .await
    .expect("cancel_job waited on the running job")
    .unwrap();
    assert!(!cancelled);
    drop(conn);

    release.notify_one();
    assert_eq!(runner.await.unwrap(), Some(JobOutcome::Succeeded));
    assert_eq!(job_state(&db.pool, id).await.0, "completed");
    db.finish().await;
}

#[tokio::test]
async fn the_sweeper_wakes_the_outbox_dispatcher_after_a_job_commits() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    schedule(&db.pool, org_id, "test.record", -1_000, None).await;
    let wake = Arc::new(Notify::new());
    let (stop, shutdown) = watch::channel(false);
    let sweeper = tokio::spawn(run_sweeper_every(
        db.pool.clone(),
        Arc::new(record()),
        Arc::new(Notify::new()),
        Arc::clone(&wake),
        Duration::from_millis(50),
        shutdown,
    ));
    tokio::time::timeout(Duration::from_secs(5), wake.notified())
        .await
        .unwrap();
    stop.send(true).unwrap();
    sweeper.await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn finished_jobs_older_than_seven_days_are_pruned() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let old = schedule(&db.pool, org_id, "test.record", -1_000, None).await;
    let recent = schedule(&db.pool, org_id, "test.record", -1_000, None).await;
    let pending = schedule(&db.pool, org_id, "test.record", 60_000, None).await;
    while run_due_job(&db.pool, &record()).await.unwrap().is_some() {}
    sqlx::query("UPDATE scheduled_jobs SET updated_at = now() - interval '8 days' WHERE id = $1")
        .bind(old)
        .execute(&db.pool)
        .await
        .unwrap();

    assert_eq!(prune_finished_jobs(&db.pool).await.unwrap(), 1);
    let left: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM scheduled_jobs ORDER BY id")
        .fetch_all(&db.pool)
        .await
        .unwrap();
    let mut want = vec![recent, pending];
    want.sort();
    assert_eq!(left, want);
    db.finish().await;
}

#[test]
fn a_second_handler_for_one_kind_is_refused() {
    let err = record()
        .register(Arc::new(TestHandler {
            kind: "test.record",
            act: Act::Record,
        }))
        .unwrap_err();
    assert!(err.to_string().contains("test.record"), "{err}");
}

#[tokio::test]
async fn sweeper_wakes_promptly_on_notify_before_long_poll() {
    let db = setup().await;
    let org_id = org(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let outbox_wake = Arc::new(Notify::new());
    let (stop, shutdown) = watch::channel(false);
    let sweeper = tokio::spawn(run_sweeper_every(
        db.pool.clone(),
        Arc::new(record()),
        Arc::clone(&wake),
        Arc::clone(&outbox_wake),
        Duration::from_secs(60),
        shutdown,
    ));

    // Give the sweeper a moment to complete its initial empty pass and park on select!.
    tokio::time::sleep(Duration::from_millis(50)).await;

    let job_id = schedule(&db.pool, org_id, "test.record", 0, None).await;
    wake.notify_one();

    // Only the wake can run the job before the 60 s poll, so any bound well below the poll proves
    // the wake path. The sweeper promises nothing about latency under load; 500 ms failed there.
    tokio::time::timeout(Duration::from_secs(10), outbox_wake.notified())
        .await
        .expect("sweeper should wake promptly on notify_one() without waiting for 60s poll");
    assert_eq!(effects(&db.pool, job_id).await, 1);

    stop.send(true).unwrap();
    sweeper.await.unwrap();
    db.finish().await;
}
