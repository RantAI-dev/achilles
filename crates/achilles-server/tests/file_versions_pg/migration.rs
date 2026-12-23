//! The two migrations on a database that holds files and serves requests: the backfill, a lock
//! that does not come free in time, and a Trash or a storage recount running beside the migration.

use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use achilles_core::config::DbConfig;
use achilles_db::Db;
use achilles_workspace::storage::reconcile_org;
use sqlx::migrate::MigrateError;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgConnection, PgPool};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::pg::{DbGuard, finish_all};
use crate::support::{
    file_asset, member, new_columns, org, point, superseded_now, uploaded_a_year_ago, version,
};

/// Every migration dated before these two.
const BEFORE: i64 = 20_270_129_000_000;
const COLUMNS: i64 = 20_270_129_090_000;
const INDEX: i64 = 20_270_129_100_000;

/// A database at the state before the migrations, and copies of it.
struct Stage {
    admin: PgPool,
    options: PgConnectOptions,
    template: String,
    guard: DbGuard,
}

impl Stage {
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL")
            .expect("TEST_DATABASE_URL must be set for the pg-tests feature");
        let options = PgConnectOptions::from_str(&url).unwrap();
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .unwrap();
        let template = format!("achilles_test_{}", Uuid::now_v7().simple());
        let mut guard = DbGuard::new(options.clone());
        guard.track(template.clone());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{template}\"")))
            .execute(&admin)
            .await
            .unwrap();
        let stage = Self {
            admin,
            options,
            template,
            guard,
        };
        let pool = stage.pool(&stage.template).await;
        sqlx::migrate!("../../migrations")
            .run_to(BEFORE, &pool)
            .await
            .unwrap();
        pool.close().await;
        stage
    }

    async fn pool(&self, name: &str) -> PgPool {
        PgPoolOptions::new()
            .max_connections(6)
            .connect_with(self.options.clone().database(name))
            .await
            .unwrap()
    }

    /// A copy of the template as it is now: its pool, and the handle the migrator takes.
    async fn copy(&mut self) -> (PgPool, Db) {
        // CREATE DATABASE refuses a template with a session, and a closed pool's may linger.
        sqlx::query(
            "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1",
        )
        .bind(&self.template)
        .execute(&self.admin)
        .await
        .unwrap();
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        self.guard.track(name.clone());
        sqlx::raw_sql(AssertSqlSafe(format!(
            "CREATE DATABASE \"{name}\" TEMPLATE \"{}\"",
            self.template
        )))
        .execute(&self.admin)
        .await
        .unwrap();
        let db = Db::connect_lazy(&DbConfig {
            url: self
                .options
                .clone()
                .database(&name)
                .to_url_lossy()
                .to_string(),
            max_connections: 2,
            acquire_timeout: Duration::from_secs(10),
        })
        .unwrap();
        (self.pool(&name).await, db)
    }

    async fn finish(self) {
        let mut guard = self.guard;
        finish_all(&mut guard, &self.admin).await;
    }
}

/// A file written as the old server leaves it.
struct File {
    org: Uuid,
    asset: Uuid,
    versions: Vec<Uuid>,
}

async fn file(pool: &PgPool, org: Uuid, versions: i32, current: usize) -> File {
    let owner = member(pool, org).await;
    let asset = file_asset(pool, org, owner).await;
    let mut ids = Vec::new();
    for number in 1..=versions {
        ids.push(version(pool, org, asset, number).await);
    }
    point(pool, asset, Some(ids[current])).await;
    File {
        org,
        asset,
        versions: ids,
    }
}

async fn applied(pool: &PgPool) -> Vec<i64> {
    sqlx::query_scalar("SELECT version FROM _sqlx_migrations WHERE version > $1 ORDER BY version")
        .bind(BEFORE)
        .fetch_all(pool)
        .await
        .unwrap()
}

async fn assert_migrated(pool: &PgPool) {
    assert_eq!(new_columns(pool).await, 5);
    let applied = applied(pool).await;
    assert!(
        applied.contains(&COLUMNS) && applied.contains(&INDEX),
        "{applied:?}"
    );
}

#[tokio::test]
async fn the_migration_gives_a_time_to_every_version_that_is_not_current() {
    let mut stage = Stage::new().await;
    let (pool, db) = stage.copy().await;
    let org = org(&pool).await;
    // Version 2 of 3 is current: an older one and a newer one are not.
    let restored = file(&pool, org, 3, 1).await;
    let single = file(&pool, org, 1, 0).await;
    let trashed = file(&pool, org, 2, 1).await;
    // No version is current, as a purge leaves a file before it deletes the rows.
    let cleared = file(&pool, org, 1, 0).await;
    point(&pool, cleared.asset, None).await;
    for file in [&restored, &single, &trashed, &cleared] {
        for version in &file.versions {
            uploaded_a_year_ago(&pool, *version).await;
        }
    }
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' \
         WHERE id = $1",
    )
    .bind(trashed.asset)
    .execute(&pool)
    .await
    .unwrap();

    achilles_db::migrate(&db).await.unwrap();

    assert_migrated(&pool).await;
    for (file, current) in [
        (&restored, Some(1)),
        (&single, Some(0)),
        (&trashed, Some(1)),
        (&cleared, None),
    ] {
        for (position, version) in file.versions.iter().enumerate() {
            let expected = (Some(position) != current).then_some(true);
            assert_eq!(
                superseded_now(&pool, *version).await,
                expected,
                "version {} of {}",
                position + 1,
                file.versions.len()
            );
        }
    }
    pool.close().await;
    db.pool().close().await;
    stage.finish().await;
}

const ASSETS: &str = "workspace_assets";
const VERSIONS: &str = "workspace_file_versions";

/// Takes the lock a reading request takes on `table`, and holds it until the transaction ends.
async fn read(conn: &mut PgConnection, table: &str) -> Result<(), sqlx::Error> {
    sqlx::query(AssertSqlSafe(format!("SELECT id FROM {table}")))
        .execute(conn)
        .await
        .map(|_| ())
}

/// Waits until a session of this database waits for a lock, or `migration` ends.
async fn wait_for_lock_wait<T>(pool: &PgPool, migration: &JoinHandle<T>) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !migration.is_finished() {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid \
             WHERE NOT l.granted AND a.datname = current_database())",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "the migration neither ran nor waited"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Waits until the first migration runs its statements, or `migration` ends. It never queues for the
/// versions, so a lock wait does not show that it is trying.
async fn wait_for_first_try<T>(pool: &PgPool, migration: &JoinHandle<T>) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !migration.is_finished() {
        let trying: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
             WHERE datname = current_database() AND pid <> pg_backend_pid() \
             AND state = 'active' AND query LIKE '-- Drive file version history%')",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if trying {
            return;
        }
        assert!(Instant::now() < deadline, "the migration did not start");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Runs the two migrations and no later one, whose own locks would answer instead of theirs. The
/// connection is its own and closes at the end, as a `migrate` process does: a migrator that fails
/// keeps its advisory lock on the connection, and the next one on the pool would wait for ever.
async fn migrate_versions(db: &Db) -> Result<(), MigrateError> {
    let own = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(db.pool().connect_options().as_ref().clone())
        .await?;
    let outcome = sqlx::migrate!("../../migrations").run_to(INDEX, &own).await;
    own.close().await;
    outcome
}

fn spawn_migration(db: &Db) -> JoinHandle<Result<(), MigrateError>> {
    let db = db.clone();
    tokio::spawn(async move { migrate_versions(&db).await })
}

#[tokio::test]
async fn a_migration_that_cannot_lock_in_time_changes_nothing_and_runs_again_later() {
    let mut stage = Stage::new().await;
    // The migration locks both tables, so a request on either one can keep it waiting.
    for held in [ASSETS, VERSIONS] {
        let (pool, db) = stage.copy().await;
        let org = org(&pool).await;
        let file = file(&pool, org, 2, 1).await;
        // A request that has read one of the two tables and not committed.
        let mut holder = pool.begin().await.unwrap();
        read(&mut holder, held).await.unwrap();

        let started = Instant::now();
        let migration = spawn_migration(&db);
        wait_for_first_try(&pool, &migration).await;
        assert!(
            !migration.is_finished(),
            "the migration ended without waiting for {held}"
        );
        for table in [ASSETS, VERSIONS] {
            let reading = Instant::now();
            let mut reader = pool.acquire().await.unwrap();
            tokio::time::timeout(Duration::from_secs(20), read(&mut reader, table))
                .await
                .expect("another reader gets the table")
                .unwrap();
            let blocked = reading.elapsed();
            assert!(
                blocked < Duration::from_secs(1),
                "a reader of {table} waited {blocked:?} while {held} was busy"
            );
        }
        let outcome = tokio::time::timeout(Duration::from_secs(20), migration)
            .await
            .expect("the migration gives up while the lock is still held")
            .unwrap();

        let err = outcome.expect_err("the lock never came free");
        assert!(err.to_string().contains("lock timeout"), "{err}");
        let gave_up = started.elapsed();
        assert!(
            gave_up >= Duration::from_secs(5) && gave_up < Duration::from_secs(10),
            "gave up on {held} after {gave_up:?}"
        );
        assert_eq!(new_columns(&pool).await, 0);
        assert_eq!(applied(&pool).await, Vec::<i64>::new());

        holder.rollback().await.unwrap();
        achilles_db::migrate(&db).await.unwrap();

        assert_migrated(&pool).await;
        assert_eq!(superseded_now(&pool, file.versions[0]).await, Some(true));
        assert_eq!(superseded_now(&pool, file.versions[1]).await, None);
        pool.close().await;
        db.pool().close().await;
    }
    stage.finish().await;
}

#[tokio::test]
async fn the_migration_needs_no_lock_on_organizations() {
    let mut stage = Stage::new().await;
    let (pool, db) = stage.copy().await;
    let org = org(&pool).await;
    file(&pool, org, 2, 1).await;
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *holder)
        .await
        .unwrap();

    migrate_versions(&db).await.unwrap();

    holder.rollback().await.unwrap();
    assert_migrated(&pool).await;
    pool.close().await;
    db.pool().close().await;
    stage.finish().await;
}

/// Whether a session of this database waits for a lock on `table`; only `pid` when it is given.
async fn waits_for(pool: &PgPool, table: &str, pid: Option<i32>) -> bool {
    sqlx::query_scalar(
        // Copies of one template share the table's oid, so the database must match too.
        "SELECT EXISTS (SELECT 1 FROM pg_locks \
         WHERE NOT granted AND relation = $1::text::regclass \
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) \
         AND ($2::int IS NULL OR pid = $2))",
    )
    .bind(table)
    .bind(pid)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A request that has read the files holds them, the migration waits for them, and a recount that
/// has read the versions asks for the files.
#[tokio::test]
async fn a_recount_that_read_the_versions_before_the_files_never_deadlocks_with_the_migration() {
    let mut stage = Stage::new().await;
    let (pool, db) = stage.copy().await;
    let org = org(&pool).await;
    file(&pool, org, 2, 1).await;
    let mut reader = pool.begin().await.unwrap();
    read(&mut reader, ASSETS).await.unwrap();
    let mut recount = pool.begin().await.unwrap();
    // An installation may look for deadlocks earlier than the default 1 s, so any cycle must show.
    sqlx::query("SET LOCAL deadlock_timeout = '50ms'")
        .execute(&mut *recount)
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *recount)
        .await
        .unwrap();

    let migration = spawn_migration(&db);
    let deadline = Instant::now() + Duration::from_secs(15);
    while !waits_for(&pool, ASSETS, None).await {
        assert!(!migration.is_finished(), "the migration did not wait");
        assert!(Instant::now() < deadline, "the migration did not wait");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    read(&mut recount, VERSIONS).await.unwrap();
    let asking = tokio::spawn(async move {
        let answer = read(&mut recount, ASSETS).await;
        (answer, recount)
    });
    // Queued behind the migration, or already answered because the migration gave way.
    while !asking.is_finished() && !waits_for(&pool, ASSETS, Some(pid)).await {
        assert!(
            Instant::now() < deadline,
            "the recount neither ran nor waited"
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    reader.rollback().await.unwrap();

    let (answer, recount) = tokio::time::timeout(Duration::from_secs(20), asking)
        .await
        .expect("the recount gets the files table")
        .unwrap();
    answer.unwrap_or_else(|err| panic!("the recount failed: {err}"));
    recount.commit().await.unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(20), migration)
        .await
        .expect("the migration ends")
        .unwrap();
    match outcome {
        Ok(_) => assert_migrated(&pool).await,
        Err(err) => assert!(err.to_string().contains("lock timeout"), "{err}"),
    }
    pool.close().await;
    db.pool().close().await;
    stage.finish().await;
}

/// The server's own daily recount, one loop for each organization, while the migration runs.
#[tokio::test]
async fn the_storage_recount_beside_the_migration_never_deadlocks() {
    let mut stage = Stage::new().await;
    let pool = stage.pool(&stage.template).await;
    // The recount is this server's own, so what it reads from later migrations must be there.
    for later in [
        include_str!("../../../../migrations/20270202090000_blobs_upload_kind.sql"),
        include_str!("../../../../migrations/20270202110000_blob_multipart_uploads.sql"),
    ] {
        sqlx::raw_sql(later).execute(&pool).await.unwrap();
    }
    let mut orgs = Vec::new();
    for _ in 0..3 {
        let org = org(&pool).await;
        file(&pool, org, 2, 1).await;
        file(&pool, org, 3, 0).await;
        orgs.push(org);
    }
    pool.close().await;

    for round in 0..20 {
        let (pool, db) = stage.copy().await;
        let stop = Arc::new(AtomicBool::new(false));
        let passes: Vec<_> = orgs.iter().map(|_| Arc::new(AtomicUsize::new(0))).collect();
        let recounts: Vec<_> = orgs
            .iter()
            .zip(&passes)
            .map(|(&org, passes)| {
                let (pool, stop, passes) = (pool.clone(), stop.clone(), passes.clone());
                tokio::spawn(async move {
                    while !stop.load(Ordering::SeqCst) {
                        reconcile_org(&pool, org).await.unwrap_or_else(|err| {
                            panic!("round {round}: the recount failed: {err}")
                        });
                        passes.fetch_add(1, Ordering::SeqCst);
                    }
                })
            })
            .collect();
        // A different number of passes first, so the migration arrives at another moment.
        wait_for_more_passes(&passes, 1 + round % 5).await;

        let outcome = tokio::time::timeout(Duration::from_secs(30), spawn_migration(&db))
            .await
            .unwrap_or_else(|_| panic!("round {round}: the migration did not end"))
            .unwrap();

        // Two more for each organization: the second one began on the schema the migration left.
        wait_for_more_passes(&passes, 2).await;
        stop.store(true, Ordering::SeqCst);
        for recount in recounts {
            recount.await.unwrap();
        }
        match outcome {
            Ok(_) => assert_migrated(&pool).await,
            Err(err) => assert!(
                err.to_string().contains("lock timeout"),
                "round {round}: {err}"
            ),
        }
        pool.close().await;
        db.pool().close().await;
    }
    stage.finish().await;
}

/// Waits until every organization has finished `more` passes from now on.
async fn wait_for_more_passes(passes: &[Arc<AtomicUsize>], more: usize) {
    for passes in passes {
        let target = passes.load(Ordering::SeqCst) + more;
        tokio::time::timeout(Duration::from_secs(30), async {
            while passes.load(Ordering::SeqCst) < target {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("the recounts keep running");
    }
}

/// The statements of a Trash in the order the server runs them, with the locks each takes.
/// `true` when the statement names the file as well as the organization.
const TRASH: [(&str, bool); 8] = [
    (
        "SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE",
        false,
    ),
    (
        "SELECT id FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR UPDATE",
        true,
    ),
    (
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
        false,
    ),
    (
        "SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE",
        false,
    ),
    (
        "SELECT v.blob_id, b.size, count(*) FROM workspace_file_versions v \
         JOIN blobs b ON b.org_id = v.org_id AND b.id = v.blob_id \
         WHERE v.org_id = $1 AND v.asset_id = $2 GROUP BY v.blob_id, b.size",
        true,
    ),
    (
        "UPDATE workspace_blob_refs SET trashed_ref_count = live_ref_count, live_ref_count = 0 \
         WHERE org_id = $1",
        false,
    ),
    (
        "UPDATE workspace_org_storage SET trashed_blob_bytes = active_blob_bytes, \
         active_blob_bytes = 0 WHERE org_id = $1",
        false,
    ),
    (
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days', \
         updated_at = now() WHERE org_id = $1 AND id = $2",
        true,
    ),
];

/// The statement before which each round starts the migration: at once, after the organization
/// lock, after the file's row lock, after the storage lock, and after the versions were read.
const PAUSES: [usize; 5] = [0, 1, 2, 4, 5];

#[tokio::test]
async fn a_trash_beside_the_migration_never_deadlocks() {
    let mut stage = Stage::new().await;
    let pool = stage.pool(&stage.template).await;
    let org = org(&pool).await;
    let file = file(&pool, org, 2, 1).await;
    ledger_rows(&pool, &file).await;
    pool.close().await;

    for round in 0..20 {
        let pause = PAUSES[round % PAUSES.len()];
        let (pool, db) = stage.copy().await;
        let mut migration = None;
        if pause == 0 {
            migration = Some(spawn_migration(&db));
            tokio::time::sleep(Duration::from_millis(round as u64)).await;
        }

        let mut tx = achilles_db::begin_request(&pool).await.unwrap();
        for (position, (sql, names_file)) in TRASH.iter().enumerate() {
            if position == pause && migration.is_none() {
                let spawned = spawn_migration(&db);
                wait_for_lock_wait(&pool, &spawned).await;
                migration = Some(spawned);
            }
            let mut query = sqlx::query(*sql).bind(file.org);
            if *names_file {
                query = query.bind(file.asset);
            }
            query.execute(&mut *tx).await.unwrap_or_else(|err| {
                panic!("round {round}: the trash failed at statement {position}: {err}")
            });
        }
        tx.commit()
            .await
            .unwrap_or_else(|err| panic!("round {round}: the trash did not commit: {err}"));
        let outcome = tokio::time::timeout(Duration::from_secs(30), migration.unwrap())
            .await
            .unwrap_or_else(|_| panic!("round {round}: the migration did not end"))
            .unwrap();

        match outcome {
            Ok(_) => assert_migrated(&pool).await,
            Err(err) => assert!(
                err.to_string().contains("lock timeout"),
                "round {round}: {err}"
            ),
        }
        pool.close().await;
        db.pool().close().await;
    }
    stage.finish().await;
}

/// The refs rows and counters of a live two version file, so the Trash has rows to move.
async fn ledger_rows(pool: &PgPool, file: &File) {
    sqlx::query(
        "INSERT INTO workspace_blob_refs \
         (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         SELECT org_id, blob_id, 200, 1, 0 FROM workspace_file_versions WHERE asset_id = $1",
    )
    .bind(file.asset)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO workspace_org_storage (org_id, active_blob_bytes) VALUES ($1, 400)")
        .bind(file.org)
        .execute(pool)
        .await
        .unwrap();
}
