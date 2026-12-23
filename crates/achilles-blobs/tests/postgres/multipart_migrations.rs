//! The migrations that add uploads in parts, on a database that already holds blobs, and with a
//! table they lock held by a request.

use std::str::FromStr;
use std::time::Instant;

use achilles_core::config::DbConfig;
use achilles_db::{Db, DbError};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use tokio::task::JoinHandle;

use super::pg::{DbGuard, finish_all};
use super::*;

/// The last version before the three migrations.
const BEFORE: i64 = 20_270_201_100_000;
const KINDS: i64 = 20_270_202_090_000;
const VALIDATE: i64 = 20_270_202_100_000;
const TABLES: i64 = 20_270_202_110_000;

/// A database of its own, migrated up to [`BEFORE`], with a blob in each state of that release.
struct Old {
    admin: PgPool,
    pool: PgPool,
    db: Db,
    guard: DbGuard,
}

impl Old {
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
        let options = PgConnectOptions::from_str(&url).unwrap();
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .unwrap();
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        let mut guard = DbGuard::new(options.clone());
        guard.track(name.clone());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .unwrap();
        let pool = PgPoolOptions::new()
            .max_connections(6)
            .connect_with(options.clone().database(&name))
            .await
            .unwrap();
        sqlx::migrate!("../../migrations")
            .run_to(BEFORE, &pool)
            .await
            .unwrap();
        let db = Db::connect_lazy(&DbConfig {
            url: options.database(&name).to_url_lossy().to_string(),
            max_connections: 2,
            acquire_timeout: Duration::from_secs(10),
        })
        .unwrap();

        let org = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Org')")
            .bind(org)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES (gen_random_uuid(), 'Uploader', 'test-hash', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO blobs \
             (id, org_id, sha256, size, content_type, filename, status, storage_key, \
              uploaded_at, expires_at) \
             SELECT gen_random_uuid(), $1, $2, 5, 'text/plain', 'a.txt', \
              CASE WHEN n <= 20 THEN 'pending' ELSE 'ready' END, \
              CASE WHEN n > 20 THEN 'blobs/old/' || n END, \
              CASE WHEN n > 20 THEN now() END, now() \
             FROM generate_series(1, 40) n",
        )
        .bind(org)
        .bind(vec![7_u8; 32])
        .execute(&pool)
        .await
        .unwrap();
        Self {
            admin,
            pool,
            db,
            guard,
        }
    }

    /// The versions applied after [`BEFORE`].
    async fn applied(&self) -> usize {
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM _sqlx_migrations WHERE version > $1")
                .bind(BEFORE)
                .fetch_one(&self.pool)
                .await
                .unwrap();
        usize::try_from(count).unwrap()
    }

    async fn has_tables(&self) -> bool {
        sqlx::query_scalar("SELECT to_regclass('blob_multipart_uploads') IS NOT NULL")
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn assert_migrated(&self) {
        let (single, ready, pending): (i64, i64, i64) = sqlx::query_as(
            "SELECT count(*) FILTER (WHERE upload_kind = 'single'), \
             count(*) FILTER (WHERE status = 'ready'), \
             count(*) FILTER (WHERE status = 'pending') FROM blobs",
        )
        .fetch_one(&self.pool)
        .await
        .unwrap();
        assert_eq!((single, ready, pending), (40, 20, 20));
        let unvalidated: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_constraint \
             WHERE conrelid = 'blobs'::regclass AND NOT convalidated",
        )
        .fetch_one(&self.pool)
        .await
        .unwrap();
        assert_eq!(unvalidated, 0);
        assert!(self.has_tables().await);
        let latest: i64 = sqlx::query_scalar("SELECT max(version) FROM _sqlx_migrations")
            .fetch_one(&self.pool)
            .await
            .unwrap();
        assert!(latest >= TABLES);
    }

    async fn finish(self) {
        self.pool.close().await;
        self.db.pool().close().await;
        let mut guard = self.guard;
        finish_all(&mut guard, &self.admin).await;
    }
}

#[tokio::test]
async fn the_multipart_migrations_keep_the_blobs_that_are_there() {
    let old = Old::new().await;

    sqlx::migrate!("../../migrations")
        .run_to(VALIDATE, &old.pool)
        .await
        .unwrap();
    achilles_db::migrate(&old.db).await.unwrap();

    old.assert_migrated().await;
    old.finish().await;
}

fn spawn_migration(db: &Db) -> JoinHandle<Result<usize, DbError>> {
    let db = db.clone();
    tokio::spawn(async move { achilles_db::migrate(&db).await })
}

/// Waits until the migration whose file starts with `first_line` runs.
async fn wait_for_first_try(pool: &PgPool, first_line: &str, migration: &JoinHandle<impl Sized>) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let trying: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
             WHERE datname = current_database() AND pid <> pg_backend_pid() \
             AND state = 'active' AND query LIKE $1 || '%')",
        )
        .bind(first_line)
        .fetch_one(pool)
        .await
        .unwrap();
        if trying {
            return;
        }
        assert!(!migration.is_finished(), "the migration did not wait");
        assert!(Instant::now() < deadline, "the migration did not start");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn a_migration_lock_timeout_can_be_retried() {
    const KIND: &str = "-- Blobs uploaded in parts";
    const ROWS: &str = "-- Checks the rows that were there";
    const UPLOADS: &str = "-- The S3 multipart upload behind a blob";
    // The statement a request holds its lock with, the migration that waits for it, the
    // migrations applied when that one gives up, and what other requests keep doing meanwhile.
    let cases = [
        ("SELECT id FROM blobs", KIND, 0, "SELECT id FROM blobs"),
        (
            "LOCK TABLE blobs IN SHARE UPDATE EXCLUSIVE MODE",
            ROWS,
            1,
            "UPDATE blobs SET filename = filename",
        ),
        (
            "UPDATE organizations SET name = name",
            UPLOADS,
            2,
            "UPDATE blobs SET filename = filename",
        ),
        (
            "UPDATE users SET display_name = display_name",
            UPLOADS,
            2,
            "UPDATE blobs SET filename = filename",
        ),
    ];
    for (held, first_line, applied, meanwhile) in cases {
        let old = Old::new().await;
        if applied > 0 {
            sqlx::migrate!("../../migrations")
                .run_to(if applied == 1 { KINDS } else { VALIDATE }, &old.pool)
                .await
                .unwrap();
        }
        let mut holder = old.pool.begin().await.unwrap();
        sqlx::query(held).execute(&mut *holder).await.unwrap();

        let started = Instant::now();
        let migration = spawn_migration(&old.db);
        wait_for_first_try(&old.pool, first_line, &migration).await;
        for _ in 0..3 {
            let asked = Instant::now();
            tokio::time::timeout(
                Duration::from_secs(20),
                sqlx::query(meanwhile).execute(&old.pool),
            )
            .await
            .expect("another request goes on")
            .unwrap();
            let blocked = asked.elapsed();
            assert!(
                blocked < Duration::from_secs(1),
                "{meanwhile} waited {blocked:?} while {held} was open"
            );
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let outcome = tokio::time::timeout(Duration::from_secs(20), migration)
            .await
            .expect("the migration gives up while the lock is still held")
            .unwrap();

        let error = outcome.expect_err("the lock never came free");
        assert!(error.to_string().contains("lock timeout"), "{error}");
        let gave_up = started.elapsed();
        assert!(
            gave_up >= Duration::from_secs(5) && gave_up < Duration::from_secs(12),
            "gave up on {held} after {gave_up:?}"
        );
        assert_eq!(old.applied().await, applied, "{held}");
        assert!(!old.has_tables().await);

        holder.rollback().await.unwrap();
        achilles_db::migrate(&old.db).await.unwrap();
        old.assert_migrated().await;
        old.finish().await;
    }
}
