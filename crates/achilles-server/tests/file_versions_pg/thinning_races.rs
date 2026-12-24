//! A pass against a pin, Trash, a purge and a new hold, in both orders, each forced by locks so
//! the interleaving is the same on every run, and one run of everything at once. Written before
//! the build; do not edit to make a test pass.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_core::workspace_hooks::{HookActor, LegalHoldGuard, NoopLegalHoldGuard};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::assets::purge::{PurgeOutcome, PurgeReason, purge_trashed_asset};
use achilles_workspace::files::{FileVersionThinningOutcome, FileVersionThinningReport};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::thinning_hold::Hold;
use crate::thinning_support::{
    DriveFile, Stopped, assert_no_drift, finished, hold_row, join, ledger, move_refs, report,
    restore, settle, sized_blob, thin, thin_with, trash, two_to_go, wait_until_blocked_by,
};

/// A pool with room for every actor of a race.
async fn wide(db: &TestDb) -> PgPool {
    PgPoolOptions::new()
        .max_connections(16)
        .connect_with(db.pool.connect_options().as_ref().clone())
        .await
        .unwrap()
}

/// A transaction with the locks every writer of a file takes first. `None` when the file is gone.
async fn writer(pool: &PgPool, file: DriveFile) -> Option<Transaction<'static, Postgres>> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM organizations WHERE id = $1 FOR KEY SHARE")
        .bind(file.org)
        .execute(&mut *tx)
        .await
        .unwrap();
    let found = sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE")
        .bind(file.asset)
        .fetch_optional(&mut *tx)
        .await
        .unwrap();
    found.map(|_| tx)
}

/// Pins `version`; `false` when it is not there any more.
async fn pin(conn: &mut PgConnection, version: Uuid) -> bool {
    let done = sqlx::query(
        "UPDATE workspace_file_versions SET is_pinned = true, unpinned_at = NULL WHERE id = $1",
    )
    .bind(version)
    .execute(conn)
    .await
    .unwrap();
    done.rows_affected() == 1
}

/// Trash, then the server's own permanent delete.
async fn purge(conn: &mut PgConnection, file: DriveFile) -> PurgeOutcome {
    trash(conn, file).await;
    purge_trashed_asset(
        conn,
        &WorkspaceHooks::default(),
        file.org,
        file.asset,
        &HookActor::system(),
        PurgeReason::Manual,
        None,
    )
    .await
    .unwrap()
}

/// A pass that has deleted its version rows and waits, its locks held, for the test.
struct Deleting {
    barrier: Transaction<'static, Postgres>,
    passing: JoinHandle<FileVersionThinningReport>,
}

impl Deleting {
    async fn start(pool: &PgPool, hold: Arc<dyn LegalHoldGuard<PgConnection>>) -> Self {
        sqlx::raw_sql(
            "CREATE FUNCTION wait_here() RETURNS trigger LANGUAGE plpgsql AS \
             $$ BEGIN PERFORM pg_advisory_xact_lock_shared(4711); RETURN NULL; END $$; \
             CREATE TRIGGER trg_wait_here AFTER DELETE ON workspace_file_versions \
             FOR EACH STATEMENT EXECUTE FUNCTION wait_here();",
        )
        .execute(pool)
        .await
        .unwrap();
        let mut barrier = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *barrier)
            .await
            .unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(4711)")
            .execute(&mut *barrier)
            .await
            .unwrap();
        let mut passing = Some(tokio::spawn({
            let pool = pool.clone();
            async move { finished(thin_with(&pool, hold.as_ref()).await) }
        }));
        wait_until_blocked_by(pool, pid, &mut passing).await;
        Self {
            barrier,
            passing: passing.unwrap(),
        }
    }

    /// Waits until `action` waits for the pass, lets the pass go on and takes both answers.
    async fn against<T>(
        self,
        pool: &PgPool,
        action: JoinHandle<T>,
    ) -> (FileVersionThinningReport, T) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() \
                 AND cardinality(pg_blocking_pids(pid)) > 0",
            )
            .fetch_one(pool)
            .await
            .unwrap();
            if waiting >= 2 {
                break;
            }
            assert!(!action.is_finished(), "the other side did not wait");
            assert!(Instant::now() < deadline, "the other side never waited");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.barrier.rollback().await.unwrap();
        (join(self.passing).await, join(action).await)
    }
}

#[tokio::test]
async fn a_pin_that_commits_first_keeps_its_version() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, ids) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;

    assert!(pin(stopped.conn(), ids[0]).await);

    assert_eq!(stopped.go().await, report(1, 1));
    assert_eq!(file.numbers(pool).await, [1, 3]);
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_pin_that_comes_behind_the_pass_finds_no_version() {
    let db = TestDb::new().await;
    let pool = wide(&db).await;
    let (file, ids) = two_to_go(&pool).await;
    let passing = Deleting::start(&pool, Arc::new(NoopLegalHoldGuard)).await;
    let pinning = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut tx = writer(&pool, file).await.expect("the file");
            let found = pin(&mut tx, ids[0]).await;
            tx.commit().await.unwrap();
            found
        }
    });

    let (done, found) = passing.against(&pool, pinning).await;

    assert_eq!((done, found), (report(1, 2), false));
    assert_eq!(file.numbers(&pool).await, [3]);
    assert_no_drift(&pool, file.org).await;
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn trash_that_commits_first_keeps_every_version() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;

    trash(stopped.conn(), file).await;

    assert_eq!(stopped.go().await, report(0, 0));
    assert_eq!(file.numbers(pool).await, [1, 2, 3]);
    assert_eq!(ledger(pool, file.org).await, (0, 600));
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn trash_that_comes_behind_the_pass_moves_what_is_left() {
    let db = TestDb::new().await;
    let pool = wide(&db).await;
    let (file, _) = two_to_go(&pool).await;
    let passing = Deleting::start(&pool, Arc::new(NoopLegalHoldGuard)).await;
    let trashing = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut tx = writer(&pool, file).await.expect("the file");
            trash(&mut tx, file).await;
            tx.commit().await.unwrap();
        }
    });

    let (done, ()) = passing.against(&pool, trashing).await;

    assert_eq!(done, report(1, 2));
    assert_eq!(file.numbers(&pool).await, [3]);
    assert_eq!(ledger(&pool, file.org).await, (0, 200));
    assert_no_drift(&pool, file.org).await;
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_purge_that_commits_first_leaves_the_pass_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (file, _) = two_to_go(pool).await;
    let mut stopped = Stopped::before(pool, file).await;

    let purged = purge(stopped.conn(), file).await;

    assert_eq!(purged, PurgeOutcome::Purged { freed_bytes: 600 });
    assert_eq!(stopped.go().await, report(0, 0));
    assert_eq!(ledger(pool, file.org).await, (0, 0));
    assert_no_drift(pool, file.org).await;
    db.finish().await;
}

#[tokio::test]
async fn a_purge_that_comes_behind_the_pass_takes_what_is_left() {
    let db = TestDb::new().await;
    let pool = wide(&db).await;
    let (file, _) = two_to_go(&pool).await;
    let passing = Deleting::start(&pool, Arc::new(NoopLegalHoldGuard)).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut tx = writer(&pool, file).await.expect("the file");
            let outcome = purge(&mut tx, file).await;
            tx.commit().await.unwrap();
            outcome
        }
    });

    let (done, purged) = passing.against(&pool, purging).await;

    assert_eq!(done, report(1, 2));
    assert_eq!(purged, PurgeOutcome::Purged { freed_bytes: 200 });
    assert_eq!(ledger(&pool, file.org).await, (0, 0));
    assert_no_drift(&pool, file.org).await;
    pool.close().await;
    db.finish().await;
}

/// A hold writer locks the asset row `FOR KEY SHARE`, then records the hold.
#[tokio::test]
async fn a_hold_that_commits_first_keeps_every_version() {
    let db = TestDb::new().await;
    let pool = wide(&db).await;
    let (file, _) = two_to_go(&pool).await;
    let flag = Arc::new(AtomicBool::new(false));
    // The row is taken FOR UPDATE here only to stop the pass where the writer would.
    let (writing, pid) = hold_row(&pool, file).await;
    let mut passing = Some(tokio::spawn({
        let (pool, hold) = (pool.clone(), Hold::placed(file.asset, flag.clone()));
        async move { finished(thin_with(&pool, &hold).await) }
    }));
    wait_until_blocked_by(&pool, pid, &mut passing).await;

    flag.store(true, Ordering::SeqCst);
    writing.commit().await.unwrap();

    let done = join(passing.unwrap()).await;
    assert_eq!((done.held, done.deleted, done.failed), (1, 0, 0));
    assert_eq!(file.numbers(&pool).await, [1, 2, 3]);
    assert_no_drift(&pool, file.org).await;
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_hold_that_comes_behind_the_pass_waits_for_it_and_covers_what_is_left() {
    let db = TestDb::new().await;
    let pool = wide(&db).await;
    let (file, _) = two_to_go(&pool).await;
    let flag = Arc::new(AtomicBool::new(false));
    let hold = Arc::new(Hold::placed(file.asset, flag.clone()));
    let passing = Deleting::start(&pool, hold.clone()).await;
    let holding = tokio::spawn({
        let (pool, flag) = (pool.clone(), flag.clone());
        async move {
            let mut tx = pool.begin().await.unwrap();
            sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR KEY SHARE")
                .bind(file.asset)
                .execute(&mut *tx)
                .await
                .unwrap();
            let covered = file.numbers(&pool).await;
            flag.store(true, Ordering::SeqCst);
            tx.commit().await.unwrap();
            covered
        }
    });

    let (done, covered) = passing.against(&pool, holding).await;

    assert_eq!(done, report(1, 2));
    assert_eq!(covered, [3]);
    assert_no_drift(&pool, file.org).await;
    pool.close().await;
    db.finish().await;
}

/// A small generator, so a run can be repeated from the seed it printed.
struct Random(u64);

impl Random {
    fn below(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % bound.max(1) as u64) as usize
    }
}

fn seed() -> u64 {
    std::env::var("ACHILLES_SEED")
        .ok()
        .and_then(|text| text.parse().ok())
        .unwrap_or_else(|| std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos() as u64 | 1)
}

#[derive(Clone, Copy)]
enum Act {
    Move,
    Upload,
    Age,
    Pin,
    Trash,
}

/// What the actors did that the end must still show.
#[derive(Default)]
struct Kept {
    /// Pinned versions and their files.
    pinned: Mutex<HashMap<Uuid, Uuid>>,
    purged: Mutex<HashSet<Uuid>>,
}

async fn act(pool: &PgPool, file: DriveFile, act: Act, random: &mut Random, kept: &Kept) {
    // Made outside the transaction, which must not wait for a second connection.
    let blob = match act {
        Act::Upload => Some(sized_blob(pool, file.org, 100).await),
        _ => None,
    };
    let Some(mut tx) = writer(pool, file).await else {
        return;
    };
    let trashed: bool =
        sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
            .bind(file.asset)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    let versions: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM workspace_file_versions WHERE asset_id = $1 ORDER BY version_number",
    )
    .bind(file.asset)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    let one = versions[random.below(versions.len())];
    match act {
        Act::Trash if trashed => restore(&mut tx, file).await,
        Act::Trash => trash(&mut tx, file).await,
        _ if trashed => {}
        Act::Move => point(&mut tx, file, one).await,
        Act::Upload => {
            let id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO workspace_file_versions \
                 (id, org_id, asset_id, version_number, blob_id) \
                 SELECT $1, $2, $3, max(version_number) + 1, $4 \
                 FROM workspace_file_versions WHERE asset_id = $3",
            )
            .bind(id)
            .bind(file.org)
            .bind(file.asset)
            .bind(blob)
            .execute(&mut *tx)
            .await
            .unwrap();
            move_refs(&mut tx, file.org, &[id], 1, 0).await;
            point(&mut tx, file, id).await;
        }
        Act::Age => {
            sqlx::query(
                "UPDATE workspace_file_versions \
                 SET superseded_at = superseded_at - interval '40 days', \
                     unpinned_at = unpinned_at - interval '2 days' \
                 WHERE asset_id = $1",
            )
            .bind(file.asset)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        // Recorded under the row lock, so the set says what the rows say.
        Act::Pin => {
            let pinned = !kept.pinned.lock().unwrap().contains_key(&one);
            sqlx::query(
                "UPDATE workspace_file_versions SET is_pinned = $2, \
                 unpinned_at = CASE WHEN $2 THEN NULL ELSE now() END WHERE id = $1",
            )
            .bind(one)
            .bind(pinned)
            .execute(&mut *tx)
            .await
            .unwrap();
            let mut set = kept.pinned.lock().unwrap();
            if pinned {
                set.insert(one, file.asset);
            } else {
                set.remove(&one);
            }
        }
    }
    tx.commit().await.unwrap();
}

async fn point(conn: &mut PgConnection, file: DriveFile, version: Uuid) {
    sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
        .bind(file.asset)
        .bind(version)
        .execute(conn)
        .await
        .unwrap();
}

/// How long the actors below may go on until a pass has deleted something.
const AT_MOST: Duration = Duration::from_secs(60);

/// What the passes of the race below came to, for the message when none of them deletes anything.
/// The times count from its start.
#[derive(Debug, Default)]
struct Passes {
    rounds: u32,
    first: Duration,
    last: Duration,
    skipped: u32,
    empty: u32,
    deleted: u64,
    failed: u64,
    /// The first five that were not skipped, with their start and end.
    reports: Vec<(Duration, Duration, FileVersionThinningReport)>,
}

impl Passes {
    fn begin(&mut self, now: Duration) {
        if self.rounds == 0 {
            self.first = now;
        }
        self.rounds += 1;
        self.last = now;
    }

    fn end(&mut self, began: Duration, now: Duration, outcome: FileVersionThinningOutcome) {
        let (FileVersionThinningOutcome::Finished(report)
        | FileVersionThinningOutcome::LimitReached { report, .. }) = outcome
        else {
            self.skipped += 1;
            return;
        };
        self.empty += u32::from(report.deleted == 0);
        self.deleted += report.deleted;
        self.failed += report.failed;
        if self.reports.len() < 5 {
            self.reports.push((began, now, report));
        }
    }
}

/// Each file as (in Trash, versions past their 30 days), for the same message. The rule about the
/// newest hundred is left out, because no file here has that many.
async fn expired(pool: &PgPool) -> Vec<(bool, i64)> {
    sqlx::query_as(
        "SELECT a.trashed_at IS NOT NULL, count(v.id) FROM workspace_assets a \
         LEFT JOIN workspace_file_versions v ON v.asset_id = a.id AND NOT v.is_pinned \
             AND v.id IS DISTINCT FROM a.current_file_version_id \
             AND v.superseded_at <= now() - interval '30 days' \
             AND (v.unpinned_at IS NULL OR v.unpinned_at <= now() - interval '24 hours') \
         WHERE a.kind = 'file' GROUP BY a.id ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn passes_pointer_moves_pins_trash_and_purges_at_once() {
    let db = TestDb::new().await;
    let pool = wide(&db).await;
    let seed = seed();
    println!("thinning race seed: {seed} (set ACHILLES_SEED to repeat)");
    let mut files = Vec::new();
    for _ in 0..2 {
        let first = DriveFile::new(&pool).await;
        files.push(first);
        for _ in 0..3 {
            files.push(first.beside(&pool).await);
        }
    }
    for file in &files {
        file.many(&pool, 1..=30, "40 days").await;
        file.current(&pool, 31).await;
    }
    for file in files.iter().step_by(4) {
        settle(&pool, file.org).await;
    }
    let kept = Arc::new(Kept::default());
    let start = Instant::now();
    let seen = Arc::new(Mutex::new(Passes::default()));
    // A pass leaves files in Trash alone, and on a slow machine the only pass of the five seconds can
    // come when most files are there. So all go on until one has deleted something beside the others.
    let going = {
        let seen = seen.clone();
        move || {
            let least = start.elapsed() < Duration::from_secs(5);
            least || (seen.lock().unwrap().deleted == 0 && start.elapsed() < AT_MOST)
        }
    };

    let mut passes = Vec::new();
    for _ in 0..2 {
        let (pool, seen, going) = (pool.clone(), seen.clone(), going.clone());
        passes.push(tokio::spawn(async move {
            while going() {
                let began = start.elapsed();
                seen.lock().unwrap().begin(began);
                let outcome = thin_with(&pool, &NoopLegalHoldGuard).await;
                seen.lock().unwrap().end(began, start.elapsed(), outcome);
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }));
    }
    let mut actors = Vec::new();
    let acts = [Act::Move, Act::Upload, Act::Age, Act::Pin, Act::Trash];
    for (which, one) in (1..).zip(acts) {
        let (pool, files, kept) = (pool.clone(), files.clone(), kept.clone());
        let going = going.clone();
        actors.push(tokio::spawn(async move {
            let mut random = Random(seed.wrapping_mul(which) | 1);
            while going() {
                let file = files[random.below(files.len())];
                act(&pool, file, one, &mut random, &kept).await;
                // About half of the files are in Trash at any time. The longer pause leaves a pass time
                // to deal with the others.
                let pause = if matches!(one, Act::Trash) { 40 } else { 2 };
                tokio::time::sleep(Duration::from_millis(pause)).await;
            }
        }));
    }
    actors.push(tokio::spawn({
        let (pool, files, kept) = (pool.clone(), files.clone(), kept.clone());
        async move {
            let mut random = Random(seed.rotate_left(17) | 1);
            for _ in 0..3 {
                tokio::time::sleep(Duration::from_millis(1_200)).await;
                let file = files[random.below(files.len())];
                let Some(mut tx) = writer(&pool, file).await else {
                    continue;
                };
                let trashed: bool = sqlx::query_scalar(
                    "SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1",
                )
                .bind(file.asset)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
                if trashed {
                    restore(&mut tx, file).await;
                }
                let outcome = purge(&mut tx, file).await;
                assert!(
                    matches!(outcome, PurgeOutcome::Purged { .. }),
                    "{outcome:?}"
                );
                kept.purged.lock().unwrap().insert(file.asset);
                tx.commit().await.unwrap();
            }
        }
    }));

    for actor in actors {
        join(actor).await;
    }
    for pass in passes {
        join(pass).await;
    }
    let files_now = expired(&pool).await;
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.failed, 0, "seed {seed}: {seen:?}");
        assert!(
            seen.deleted > 0,
            "no pass deleted anything, seed {seed}: {seen:?}, files (in Trash, expired) {files_now:?}"
        );
    }
    let still: HashSet<Uuid> = sqlx::query_scalar("SELECT id FROM workspace_file_versions")
        .fetch_all(&pool)
        .await
        .unwrap()
        .into_iter()
        .collect();
    let purged = kept.purged.lock().unwrap().clone();
    // A pinned version goes only with its whole file.
    for (version, asset) in kept.pinned.lock().unwrap().iter() {
        assert!(
            still.contains(version) || purged.contains(asset),
            "seed {seed}: pinned version {version} is gone"
        );
    }
    thin(&pool).await;
    assert_eq!(thin(&pool).await, report(0, 0), "seed {seed}");
    for file in files.iter().step_by(4) {
        assert_no_drift(&pool, file.org).await;
    }
    pool.close().await;
    db.finish().await;
}
