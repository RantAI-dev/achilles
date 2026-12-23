#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The migrations that let a comment thread anchor to an object, on a database that already holds
//! text threads, with a table a request holds, and the rows the new checks refuse.

#[path = "../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use std::str::FromStr;
use std::time::{Duration, Instant};

use achilles_core::config::DbConfig;
use achilles_db::{Db, DbError};
use db_guard::{DbGuard, finish_all};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use tokio::task::JoinHandle;
use uuid::Uuid;

/// The last version before the two migrations.
const BEFORE: i64 = 20_270_203_090_000;
const COLUMNS: i64 = 20_270_210_090_000;
const VALIDATED: i64 = 20_270_210_090_100;

/// The head of the first migration's text, as `pg_stat_activity` shows it while it runs.
const FIRST_LINE: &str = "-- Comment threads on an object";
const SECOND_LINE: &str = "-- Checks the rows that were there before";

/// A database of its own, migrated up to [`BEFORE`], with a Doc that holds one text thread and a
/// deck for the object rows.
struct Old {
    admin: PgPool,
    pool: PgPool,
    db: Db,
    guard: DbGuard,
    org: Uuid,
    doc: Uuid,
    deck: Uuid,
    thread: Uuid,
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

        let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
        let (doc, deck) = (Uuid::now_v7(), Uuid::now_v7());
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Org')")
            .bind(org)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, 'Writer', 'test-hash', 'active')",
        )
        .bind(user)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .execute(&pool)
        .await
        .unwrap();
        for (asset, kind) in [(doc, "doc"), (deck, "slide")] {
            sqlx::query(
                "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
                 VALUES ($1, $2, $3, 'Launch', $4)",
            )
            .bind(asset)
            .bind(org)
            .bind(kind)
            .bind(user)
            .execute(&pool)
            .await
            .unwrap();
        }

        let old = Self {
            admin,
            pool,
            db,
            guard,
            org,
            doc,
            deck,
            thread: Uuid::now_v7(),
        };
        old.insert_as_before(old.thread).await.unwrap();
        old
    }

    /// The insert the server of the release before makes: it names no `anchor_object`.
    async fn insert_as_before(&self, id: Uuid) -> Result<(), sqlx::Error> {
        sqlx::query(
            "INSERT INTO doc_comment_threads \
             (id, org_id, asset_id, anchor_start, anchor_end, generation, quoted_text) \
             VALUES ($1, $2, $3, '\\x00010000', '\\x00010000', 1, 'old quote')",
        )
        .bind(id)
        .bind(self.org)
        .bind(self.doc)
        .execute(&self.pool)
        .await
        .map(|_| ())
    }

    /// Inserts one thread with the given SQL literals for the five anchor columns.
    async fn insert(&self, columns: [&str; 5]) -> Result<(), sqlx::Error> {
        let [start, end, generation, quote, object] = columns;
        sqlx::query(AssertSqlSafe(format!(
            "INSERT INTO doc_comment_threads \
             (id, org_id, asset_id, anchor_start, anchor_end, generation, quoted_text, \
              anchor_object) \
             VALUES ($1, $2, $3, {start}, {end}, {generation}, {quote}, {object})"
        )))
        .bind(Uuid::now_v7())
        .bind(self.org)
        .bind(if object == NONE { self.doc } else { self.deck })
        .execute(&self.pool)
        .await
        .map(|_| ())
    }

    async fn has_column(&self) -> bool {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM information_schema.columns \
             WHERE table_name = 'doc_comment_threads' AND column_name = 'anchor_object')",
        )
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    async fn applied(&self) -> Vec<i64> {
        sqlx::query_scalar(
            "SELECT version FROM _sqlx_migrations WHERE version > $1 ORDER BY version",
        )
        .bind(BEFORE)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    /// The migrations are in, their checks are validated and the old thread is as it was.
    async fn assert_migrated(&self) {
        assert!(self.has_column().await);
        let applied = self.applied().await;
        assert!(applied.contains(&COLUMNS) && applied.contains(&VALIDATED));
        let validated: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_constraint \
             WHERE conrelid = 'doc_comment_threads'::regclass AND convalidated \
             AND conname LIKE 'ck\\_doc\\_comment\\_threads\\_anchor%'",
        )
        .fetch_one(&self.pool)
        .await
        .unwrap();
        // The two of the text columns, and the two new ones.
        assert_eq!(validated, 4);
        let row: (Vec<u8>, Vec<u8>, i64, String, Option<String>) = sqlx::query_as(
            "SELECT anchor_start, anchor_end, generation, quoted_text, anchor_object::text \
             FROM doc_comment_threads WHERE id = $1",
        )
        .bind(self.thread)
        .fetch_one(&self.pool)
        .await
        .unwrap();
        assert_eq!(
            row,
            (
                vec![0, 1, 0, 0],
                vec![0, 1, 0, 0],
                1,
                "old quote".to_owned(),
                None
            )
        );
        // The server of the release before still writes while the deploy rolls over.
        self.insert_as_before(Uuid::now_v7()).await.unwrap();
    }

    /// Starts the migrations and returns once the one whose file starts with `first_line` runs.
    async fn spawn_migration(&self, first_line: &str) -> JoinHandle<Result<usize, DbError>> {
        let db = self.db.clone();
        let migration = tokio::spawn(async move { achilles_db::migrate(&db).await });
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let trying: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                 WHERE datname = current_database() AND pid <> pg_backend_pid() \
                 AND state = 'active' AND query LIKE $1 || '%')",
            )
            .bind(first_line)
            .fetch_one(&self.pool)
            .await
            .unwrap();
            if trying {
                return migration;
            }
            assert!(!migration.is_finished(), "the migration did not wait");
            assert!(Instant::now() < deadline, "the migration did not start");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Whether PostgreSQL has checked the old rows against each of the two new constraints.
    async fn new_checks_validated(&self) -> Vec<bool> {
        sqlx::query_scalar(
            "SELECT convalidated FROM pg_constraint \
             WHERE conrelid = 'doc_comment_threads'::regclass AND conname IN \
             ('ck_doc_comment_threads_anchor', 'ck_doc_comment_threads_anchor_object') \
             ORDER BY conname",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    async fn finish(self) {
        self.pool.close().await;
        self.db.pool().close().await;
        let mut guard = self.guard;
        finish_all(&mut guard, &self.admin).await;
    }
}

const START: &str = "'\\x00010000'";
const SLIDE: &str = r#"'{"kind":"slide","pageId":"p1"}'"#;
const NONE: &str = "NULL";

#[tokio::test]
async fn the_migrations_keep_old_threads_and_take_either_anchor() {
    let old = Old::new().await;

    achilles_db::migrate(&old.db).await.unwrap();

    old.assert_migrated().await;
    let cell = r#"'{"kind":"cell","sheetId":"s1","cell":"r1:c1"}'"#;
    for columns in [
        [START, START, "1", "'quote'", NONE],
        [NONE, NONE, NONE, NONE, SLIDE],
        [NONE, NONE, NONE, "'what it said'", SLIDE],
        [NONE, NONE, NONE, NONE, cell],
    ] {
        old.insert(columns)
            .await
            .unwrap_or_else(|err| panic!("{columns:?}: {err}"));
    }
    old.finish().await;
}

#[tokio::test]
async fn a_thread_without_exactly_one_whole_anchor_is_refused() {
    const ANCHOR: &str = "ck_doc_comment_threads_anchor";
    const OBJECT: &str = "ck_doc_comment_threads_anchor_object";
    let old = Old::new().await;
    achilles_db::migrate(&old.db).await.unwrap();

    let cases = [
        ("both anchors", [START, START, "1", "'q'", SLIDE], ANCHOR),
        ("neither", [NONE, NONE, NONE, NONE, NONE], ANCHOR),
        ("a quote alone", [NONE, NONE, NONE, "'q'", NONE], ANCHOR),
        ("no start", [NONE, START, "1", "'q'", NONE], ANCHOR),
        ("no end", [START, NONE, "1", "'q'", NONE], ANCHOR),
        ("no generation", [START, START, NONE, "'q'", NONE], ANCHOR),
        ("no quote", [START, START, "1", NONE, NONE], ANCHOR),
        (
            "object and a start",
            [START, NONE, NONE, NONE, SLIDE],
            ANCHOR,
        ),
        (
            "object and an end",
            [NONE, START, NONE, NONE, SLIDE],
            ANCHOR,
        ),
        (
            "object and a generation",
            [NONE, NONE, "1", NONE, SLIDE],
            ANCHOR,
        ),
        (
            "another kind",
            [NONE, NONE, NONE, NONE, r#"'{"kind":"page"}'"#],
            OBJECT,
        ),
        (
            "no kind",
            [NONE, NONE, NONE, NONE, r#"'{"pageId":"p1"}'"#],
            OBJECT,
        ),
        (
            "a null kind",
            [NONE, NONE, NONE, NONE, r#"'{"kind":null}'"#],
            OBJECT,
        ),
        (
            "a kind in a list",
            [NONE, NONE, NONE, NONE, r#"'{"kind":["slide"]}'"#],
            OBJECT,
        ),
        ("a list", [NONE, NONE, NONE, NONE, r#"'["slide"]'"#], OBJECT),
        ("a string", [NONE, NONE, NONE, NONE, r#"'"slide"'"#], OBJECT),
        ("a JSON null", [NONE, NONE, NONE, NONE, "'null'"], OBJECT),
    ];
    for (what, columns, constraint) in cases {
        let err = old.insert(columns).await.expect_err(what);
        let db = err.as_database_error().expect(what);
        assert_eq!(db.constraint(), Some(constraint), "{what}: {db}");
    }

    // The limit is on the bytes of the text PostgreSQL writes for the value, not its characters.
    let empty = r#"{"kind": "slide", "pageId": ""}"#.len();
    for (id, allowed) in [
        ("a".repeat(512 - empty), true),
        ("a".repeat(513 - empty), false),
        ("\u{1F600}".repeat(120), true),
        ("\u{1F600}".repeat(125), false),
    ] {
        let object = format!(r#"'{{"kind": "slide", "pageId": "{id}"}}'"#);
        let outcome = old.insert([NONE, NONE, NONE, NONE, &object]).await;
        let refused_by = outcome.as_ref().err().and_then(|err| {
            err.as_database_error()
                .and_then(sqlx::error::DatabaseError::constraint)
        });
        let expected = (!allowed).then_some(OBJECT);
        assert_eq!(refused_by, expected, "{} bytes: {outcome:?}", id.len());
        assert_eq!(outcome.is_ok(), allowed);
    }
    old.finish().await;
}

#[tokio::test]
async fn a_migration_that_cannot_lock_in_time_changes_nothing_and_runs_again_later() {
    let old = Old::new().await;
    // A request that has read the threads and not committed.
    let mut holder = old.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM doc_comment_threads")
        .execute(&mut *holder)
        .await
        .unwrap();

    let started = Instant::now();
    let migration = old.spawn_migration(FIRST_LINE).await;
    for _ in 0..3 {
        let asked = Instant::now();
        tokio::time::timeout(
            Duration::from_secs(20),
            old.insert_as_before(Uuid::now_v7()),
        )
        .await
        .expect("another request goes on")
        .unwrap();
        let blocked = asked.elapsed();
        assert!(
            blocked < Duration::from_secs(1),
            "a write waited {blocked:?}"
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
        "gave up after {gave_up:?}"
    );
    assert!(!old.has_column().await);
    assert_eq!(old.applied().await, Vec::<i64>::new());

    holder.rollback().await.unwrap();
    achilles_db::migrate(&old.db).await.unwrap();
    old.assert_migrated().await;
    old.finish().await;
}

#[tokio::test]
async fn the_second_migration_gives_up_on_a_busy_table_and_leaves_the_first_in_place() {
    let old = Old::new().await;
    sqlx::migrate!("../../migrations")
        .run_to(COLUMNS, &old.pool)
        .await
        .unwrap();
    // The first one reads no row, so the new checks stay unchecked until the second.
    assert_eq!(old.new_checks_validated().await, [false, false]);

    // What a vacuum or an index build holds.
    let mut holder = old.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE doc_comment_threads IN SHARE UPDATE EXCLUSIVE MODE")
        .execute(&mut *holder)
        .await
        .unwrap();
    let migration = old.spawn_migration(SECOND_LINE).await;
    old.insert_as_before(Uuid::now_v7()).await.unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(20), migration)
        .await
        .expect("the migration gives up while the lock is still held")
        .unwrap();

    let error = outcome.expect_err("the lock never came free");
    assert!(error.to_string().contains("lock timeout"), "{error}");
    assert_eq!(old.applied().await, [COLUMNS]);
    assert_eq!(old.new_checks_validated().await, [false, false]);

    holder.rollback().await.unwrap();
    achilles_db::migrate(&old.db).await.unwrap();
    old.assert_migrated().await;
    assert_eq!(old.new_checks_validated().await, [true, true]);
    old.finish().await;
}
