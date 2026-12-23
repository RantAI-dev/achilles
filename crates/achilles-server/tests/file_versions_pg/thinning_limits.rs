//! How much one pass does, where it goes on, who else may run one, and the loop. Written before the
//! build; do not edit to make a test pass.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::workspace_hooks::{BoxFuture, NoopLegalHoldGuard};
use achilles_workspace::files::{
    FILE_VERSION_THINNING_FIRST_DELAY, FILE_VERSION_THINNING_INTERVAL, FileVersionThinningLimits,
    FileVersionThinningOutcome, FileVersionThinningReport, run_file_version_thinning_loop,
    run_file_version_thinning_once,
};
use sqlx::PgPool;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::pg::TestDb;
use crate::thinning_hold::{DELETING, Hold};
use crate::thinning_support::{
    DriveFile, assert_no_drift, audits, finished, hold_row, join, pass, patient_limits, report,
    settle, superseded, thin, thin_with, two_to_go,
};

/// The report and the cursor of a pass that must have stopped at its limit.
fn stopped(
    outcome: FileVersionThinningOutcome,
) -> (
    FileVersionThinningReport,
    achilles_workspace::files::FileVersionThinningCursor,
) {
    match outcome {
        FileVersionThinningOutcome::LimitReached {
            report,
            resume_after,
        } => (report, resume_after),
        other => panic!("the pass did not stop at its limit: {other:?}"),
    }
}

/// A file of its own organization with `old` versions to delete and a current one.
async fn with_old(pool: &PgPool, old: i32) -> DriveFile {
    let file = DriveFile::new(pool).await;
    file.many(pool, 1..=old, "40 days").await;
    file.current(pool, old + 1).await;
    settle(pool, file.org).await;
    file
}

#[tokio::test]
async fn three_hundred_old_versions_take_twelve_transactions_of_25() {
    let limits = FileVersionThinningLimits::default();
    assert_eq!(
        limits,
        FileVersionThinningLimits {
            transactions: 2_000,
            transactions_per_file: 200,
            lock_limit: Duration::from_secs(2),
        }
    );
    assert_eq!(FILE_VERSION_THINNING_FIRST_DELAY, Duration::from_secs(600));
    assert_eq!(FILE_VERSION_THINNING_INTERVAL, Duration::from_secs(3_600));
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = with_old(pool, 300).await;
    let hold = Hold::default();

    let outcome = run_file_version_thinning_once(pool, &hold, &limits, None).await;

    assert_eq!(finished(outcome.unwrap()), report(1, 300));
    assert_eq!(file.numbers(pool).await, [301]);
    let rows = audits(pool, file.org).await;
    let counts: Vec<i64> = rows
        .iter()
        .map(|(_, metadata)| metadata["count"].as_i64().unwrap())
        .collect();
    assert_eq!(counts, [25; 12]);
    // Once while it looks, then once under the lock of each transaction.
    assert_eq!(hold.times(file.asset), 13);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_pass_stops_after_its_transactions_and_names_the_file_it_stopped_in() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let file = with_old(pool, 300).await;
    let limits = FileVersionThinningLimits {
        transactions: 11,
        ..patient_limits()
    };

    let (done, resume_after) = stopped(pass(pool, &limits, None).await);

    assert_eq!(done, report(1, 275));
    assert_eq!(resume_after, file.cursor());
    assert_eq!(file.numbers(pool).await.len(), 26);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// A file that is not through waits for the next round: it must not hold up the others.
#[tokio::test]
async fn the_next_pass_goes_on_after_the_cursor() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let first = with_old(pool, 60).await;
    let second = first.beside(pool).await;
    second.many(pool, 1..=2, "40 days").await;
    second.current(pool, 3).await;
    settle(pool, first.org).await;
    let limits = FileVersionThinningLimits {
        transactions: 1,
        ..patient_limits()
    };

    let (done, resume_after) = stopped(pass(pool, &limits, None).await);
    assert_eq!(done, report(1, 25));
    assert_eq!(resume_after, first.cursor());

    let next = finished(pass(pool, &limits, Some(resume_after)).await);
    assert_eq!(next, report(1, 2));
    assert_eq!(first.numbers(pool).await.len(), 36);
    assert_eq!(second.numbers(pool).await, [3]);

    assert_eq!(
        thin(pool).await,
        report(1, 35),
        "the rest, in the next round"
    );
    assert_no_drift(pool, first.org).await;
    db.finish().await;
}

#[tokio::test]
async fn transactions_that_run_out_between_two_files_stop_after_the_first() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let first = with_old(pool, 2).await;
    let second = first.beside(pool).await;
    second.many(pool, 1..=2, "40 days").await;
    second.current(pool, 3).await;
    settle(pool, first.org).await;
    let limits = FileVersionThinningLimits {
        transactions: 1,
        ..patient_limits()
    };

    let (done, resume_after) = stopped(pass(pool, &limits, None).await);
    assert_eq!(done, report(1, 2));
    assert_eq!(resume_after, first.cursor());
    assert_eq!(second.numbers(pool).await, [1, 2, 3]);

    let next = finished(pass(pool, &limits, Some(resume_after)).await);
    assert_eq!(next, report(1, 2));
    assert_no_drift(pool, first.org).await;
    db.finish().await;
}

#[tokio::test]
async fn one_file_cannot_use_up_a_pass() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let long = with_old(pool, 60).await;
    let short = long.beside(pool).await;
    short.many(pool, 1..=2, "40 days").await;
    short.current(pool, 3).await;
    settle(pool, long.org).await;
    let limits = FileVersionThinningLimits {
        transactions_per_file: 1,
        ..patient_limits()
    };

    let done = finished(pass(pool, &limits, None).await);

    assert_eq!(done, report(2, 27));
    assert_eq!(long.numbers(pool).await.len(), 36);
    assert_eq!(short.numbers(pool).await, [3]);
    assert_no_drift(pool, long.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_pass_goes_through_more_than_one_page_of_files() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let mut orgs = Vec::new();
    for _ in 0..3 {
        let first = DriveFile::new(pool).await;
        let mut files = vec![first];
        for _ in 1..37 {
            files.push(first.beside(pool).await);
        }
        for file in files {
            file.many(pool, 1..=2, "40 days").await;
            file.current(pool, 3).await;
        }
        settle(pool, first.org).await;
        orgs.push(first.org);
    }

    assert_eq!(thin(pool).await, report(111, 222));

    assert_eq!(thin(pool).await, report(0, 0));
    for org in orgs {
        assert_no_drift(pool, org).await;
    }
    db.finish().await;
}

/// Makes every delete of a version of `file` fail in the database.
async fn always_fails(pool: &PgPool, file: DriveFile) {
    sqlx::raw_sql(
        "CREATE TABLE doomed (asset uuid PRIMARY KEY); \
         CREATE FUNCTION refuse_doomed() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN \
             IF EXISTS (SELECT 1 FROM doomed WHERE asset = OLD.asset_id) THEN \
                 RAISE EXCEPTION 'refused'; \
             END IF; \
             RETURN OLD; \
         END $$; \
         CREATE TRIGGER trg_refuse_doomed BEFORE DELETE ON workspace_file_versions \
         FOR EACH ROW EXECUTE FUNCTION refuse_doomed();",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO doomed VALUES ($1)")
        .bind(file.asset)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn files_that_always_fail_do_not_hold_up_the_later_ones() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let broken = with_old(pool, 2).await;
    let unreadable = broken.beside(pool).await;
    let later = broken.beside(pool).await;
    for file in [unreadable, later] {
        file.many(pool, 1..=2, "40 days").await;
        file.current(pool, 3).await;
    }
    settle(pool, broken.org).await;
    always_fails(pool, broken).await;
    let hold = Hold::failing(&[(unreadable.asset, DELETING)]);
    let limits = FileVersionThinningLimits {
        transactions: 2,
        ..patient_limits()
    };

    // A failure costs a transaction, so the limit falls between the two that fail and the third.
    let outcome = run_file_version_thinning_once(pool, &hold, &limits, None).await;
    let (done, resume_after) = stopped(outcome.unwrap());
    assert_eq!((done.failed, done.deleted, done.files), (2, 0, 0));
    assert_eq!(resume_after, unreadable.cursor());

    let outcome =
        run_file_version_thinning_once(pool, &hold, &patient_limits(), Some(resume_after)).await;
    assert_eq!(finished(outcome.unwrap()), report(1, 2));
    assert_eq!(later.numbers(pool).await, [3]);
    assert_eq!(broken.numbers(pool).await, [1, 2, 3]);
    assert_eq!(unreadable.numbers(pool).await, [1, 2, 3]);
    assert_no_drift(pool, broken.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_pass_is_skipped_while_another_server_holds_the_advisory_lock() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let mut other = pool.acquire().await.unwrap().detach();
    sqlx::query("SELECT pg_advisory_lock(hashtextextended('achilles_file_version_thinning', 0))")
        .execute(&mut other)
        .await
        .unwrap();

    assert_eq!(
        thin_with(pool, &NoopLegalHoldGuard).await,
        FileVersionThinningOutcome::Skipped
    );
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);

    sqlx::query("SELECT pg_advisory_unlock(hashtextextended('achilles_file_version_thinning', 0))")
        .execute(&mut other)
        .await
        .unwrap();
    assert_eq!(thin(pool).await, report(1, 2));
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_second_pass_is_skipped_while_one_deletes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let second = Arc::new(std::sync::Mutex::new(None));
    let act = {
        let (pool, second) = (pool.clone(), second.clone());
        move || -> BoxFuture<'static, ()> {
            let (pool, second) = (pool.clone(), second.clone());
            Box::pin(async move {
                let outcome = thin_with(&pool, &NoopLegalHoldGuard).await;
                *second.lock().unwrap() = Some(outcome);
            })
        }
    };
    let hold = Hold::acting(file.asset, DELETING, act);

    assert_eq!(finished(thin_with(pool, &hold).await), report(1, 2));

    assert_eq!(
        second.lock().unwrap().take(),
        Some(FileVersionThinningOutcome::Skipped)
    );
    assert_eq!(thin(pool).await, report(0, 0), "the lock is free again");
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// A pass that is dropped, as at shutdown, leaves no lock and no half-deleted batch behind.
#[tokio::test]
async fn a_pass_dropped_halfway_deletes_nothing_and_frees_its_lock() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let hold = Hold::acting(file.asset, DELETING, || Box::pin(std::future::pending()));

    let dropped = tokio::time::timeout(Duration::from_secs(2), thin_with(pool, &hold)).await;

    assert!(dropped.is_err());
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    let deadline = Instant::now() + Duration::from_secs(10);
    let done = loop {
        // PostgreSQL frees the advisory lock once it sees that the connection is closed.
        if let FileVersionThinningOutcome::Finished(done) =
            thin_with(pool, &NoopLegalHoldGuard).await
        {
            break done;
        }
        assert!(Instant::now() < deadline, "the lock stayed taken");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(done, report(1, 2));
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// Each statement stays within the limit, the transaction as a whole does not.
#[tokio::test]
async fn work_past_the_lock_limit_deletes_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    sqlx::raw_sql(
        "CREATE FUNCTION slow_here() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN PERFORM pg_sleep(0.7); RETURN NULL; END $$; \
         CREATE TRIGGER trg_slow_versions AFTER DELETE ON workspace_file_versions \
         FOR EACH STATEMENT EXECUTE FUNCTION slow_here(); \
         CREATE TRIGGER trg_slow_refs AFTER DELETE ON workspace_blob_refs \
         FOR EACH STATEMENT EXECUTE FUNCTION slow_here();",
    )
    .execute(pool)
    .await
    .unwrap();
    let limits = FileVersionThinningLimits {
        lock_limit: Duration::from_secs(1),
        ..FileVersionThinningLimits::default()
    };

    let done = finished(pass(pool, &limits, None).await);

    assert_eq!((done.failed, done.deleted), (1, 0));
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    assert!(audits(pool, file.org).await.is_empty());
    assert_eq!(thin(pool).await, report(1, 2), "with more time it goes");
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_row_that_stays_locked_past_the_limit_is_left_for_a_later_pass() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let behind = file.beside(pool).await;
    behind.old(pool, 1, "40 days").await;
    behind.current(pool, 2).await;
    settle(pool, file.org).await;
    assert!(file.asset < behind.asset, "the pass comes to it later");
    let (holder, _) = hold_row(pool, file).await;
    let limits = FileVersionThinningLimits {
        lock_limit: Duration::from_secs(1),
        ..FileVersionThinningLimits::default()
    };

    // The row is held until the pass has given up by itself.
    let passing = tokio::spawn({
        let pool = pool.clone();
        async move { pass(&pool, &limits, None).await }
    });
    let done = finished(join(passing).await);
    holder.rollback().await.unwrap();

    assert_eq!((done.failed, done.deleted), (1, 1));
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    assert_eq!(behind.numbers(pool).await, [2]);
    assert_eq!(thin(pool).await, report(1, 2));
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

/// The loop in a task, with its shutdown switch.
fn looping(
    pool: &PgPool,
    first_delay: Duration,
    interval: Duration,
) -> (watch::Sender<bool>, JoinHandle<()>) {
    let (stop, stopped) = watch::channel(false);
    let handle = tokio::spawn(run_file_version_thinning_loop(
        pool.clone(),
        Arc::new(NoopLegalHoldGuard),
        first_delay,
        interval,
        stopped,
    ));
    (stop, handle)
}

/// Waits until `file` has only the version `current`.
async fn thinned_by_the_loop(
    pool: &PgPool,
    file: DriveFile,
    current: i32,
    handle: &mut Option<JoinHandle<()>>,
) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while file.numbers(pool).await != [current] {
        if handle.as_ref().is_some_and(JoinHandle::is_finished) {
            join(handle.take().unwrap()).await;
            panic!("the loop ended by itself");
        }
        assert!(Instant::now() < deadline, "the loop did not thin the file");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn the_loop_runs_runs_again_and_stops_at_shutdown() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let (stop, handle) = looping(pool, Duration::from_millis(10), Duration::from_millis(50));
    let mut handle = Some(handle);
    thinned_by_the_loop(pool, file, 3, &mut handle).await;

    // A second file, written after the first pass, is for a later one. Its old version gets its age
    // last, so no pass sees it before the ledger counts it.
    let later = file.beside(pool).await;
    let left_long_ago = later.version(pool, 1).await;
    later.current(pool, 2).await;
    settle(pool, later.org).await;
    superseded(pool, left_long_ago, "40 days").await;
    thinned_by_the_loop(pool, later, 2, &mut handle).await;

    stop.send(true).unwrap();
    join(handle.unwrap()).await;
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn the_loop_waits_for_its_first_delay_and_stops_while_it_waits() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let (stop, handle) = looping(pool, Duration::from_secs(3_600), Duration::from_millis(10));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!handle.is_finished(), "the loop ended by itself");
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);

    stop.send(true).unwrap();
    join(handle).await;
    db.finish().await;
}
