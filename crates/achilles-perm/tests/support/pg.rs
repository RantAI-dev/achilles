//! A fresh PostgreSQL database per test, with every `migrations/*.sql` applied in name order.
//! Shared by the `pg-tests` targets of achilles-perm and achilles-audit (`#[path]` include).
//! Written by the lead before the build; do not edit to make a test pass.

use std::path::Path;
use std::str::FromStr;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

pub struct TestDb {
    pub pool: PgPool,
    admin: PgPool,
    name: String,
}

impl TestDb {
    /// Creates `achilles_test_<uuid>` next to `TEST_DATABASE_URL` as a copy of a database with
    /// every migration applied (see `migrated_template`). Panics, so the test fails, when the
    /// variable is unset: a pg test never passes without a database.
    pub async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect(
            "TEST_DATABASE_URL must be set for the pg-tests feature; run scripts/check.sh --part contract",
        );
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .expect("connect to TEST_DATABASE_URL");
        let template = migrated_template(&admin, &options).await;
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        sqlx::raw_sql(AssertSqlSafe(format!(
            "CREATE DATABASE \"{name}\" TEMPLATE \"{template}\""
        )))
        .execute(&admin)
        .await
        .expect("create the test database");
        let pool = PgPoolOptions::new()
            .max_connections(4)
            // A commit need not wait for the WAL flush: a test database never outlives a crash.
            .connect_with(
                options
                    .database(&name)
                    .options([("synchronous_commit", "off")]),
            )
            .await
            .expect("connect to the test database");
        Self { pool, admin, name }
    }

    /// Drops the database. A test that panics before this leaves it behind; the names all start
    /// with `achilles_test_`, so they are easy to clean up by hand.
    pub async fn finish(self) {
        self.pool.close().await;
        sqlx::raw_sql(AssertSqlSafe(format!(
            "DROP DATABASE IF EXISTS \"{}\" WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .expect("drop the test database");
    }
}

/// A database with every migration applied, named for a digest of the migrations' names and
/// contents, built once and copied by every test: applying the migrations took about 5 s per
/// test, a copy takes under 1 s. Test processes start at once, so an advisory lock lets one build
/// it under a temporary name and rename it when done; nobody ever copies a half-built template.
/// The lock is per database, so every process must reach the server through the same
/// TEST_DATABASE_URL database. A migration that stores `pg_current_xact_id()` (the notify
/// consumer's cursor) keeps the xid of the template build; a copy starts with no outbox rows, so
/// every row a test writes is still above it. A template left by older migrations stays until
/// someone drops it, like a database a panicking test leaves.
async fn migrated_template(admin: &PgPool, options: &PgConnectOptions) -> String {
    let files = migrations();
    let mut text = String::new();
    for (file, sql) in &files {
        text.push_str(file);
        text.push('\u{1}'); // PostgreSQL text cannot hold NUL
        text.push_str(sql);
        text.push('\u{1}'); // PostgreSQL text cannot hold NUL
    }
    let digest: String = sqlx::query_scalar("SELECT md5($1)")
        .bind(&text)
        .fetch_one(admin)
        .await
        .expect("digest the migrations");
    let name = format!("achilles_tmpl_{digest}");
    let building = format!("{name}_building");
    // A session lock, so lock, check, build and unlock must use one connection. A panic needs no
    // explicit unlock: the admin pool belongs to this call, and closing its session releases it.
    let mut conn = admin.acquire().await.expect("acquire the admin connection");
    sqlx::query("SELECT pg_advisory_lock(hashtext('achilles_tmpl'))")
        .execute(&mut *conn)
        .await
        .expect("take the template lock");
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
            .bind(&name)
            .fetch_one(&mut *conn)
            .await
            .expect("look for the template");
    if !exists {
        // A process that died mid-build leaves this behind.
        for sql in [
            format!("DROP DATABASE IF EXISTS \"{building}\" WITH (FORCE)"),
            format!("CREATE DATABASE \"{building}\""),
        ] {
            sqlx::raw_sql(AssertSqlSafe(sql))
                .execute(&mut *conn)
                .await
                .expect("start building the template");
        }
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone().database(&building))
            .await
            .expect("connect to the template");
        for (file, sql) in files {
            sqlx::raw_sql(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .unwrap_or_else(|err| panic!("migration {file} failed: {err}"));
        }
        // A rename, and every copy, fails while anyone is connected to the database. Closing the
        // pool does not wait for its backend to exit, so wait for that, and refuse new connections.
        pool.close().await;
        sqlx::query(
            "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1",
        )
        .bind(&building)
        .execute(&mut *conn)
        .await
        .expect("end the template's connections");
        for sql in [
            format!("ALTER DATABASE \"{building}\" ALLOW_CONNECTIONS false"),
            format!("ALTER DATABASE \"{building}\" RENAME TO \"{name}\""),
        ] {
            sqlx::raw_sql(AssertSqlSafe(sql))
                .execute(&mut *conn)
                .await
                .expect("publish the template");
        }
    }
    sqlx::query("SELECT pg_advisory_unlock(hashtext('achilles_tmpl'))")
        .execute(&mut *conn)
        .await
        .expect("release the template lock");
    name
}

/// Every `YYYYMMDDHHMMSS_name.sql` in the repository's `migrations/`, sorted by name.
fn migrations() -> Vec<(String, String)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    let mut files: Vec<(String, String)> = std::fs::read_dir(&dir)
        .expect("read migrations/")
        .map(|entry| entry.expect("read a migrations/ entry").path())
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?.to_owned();
            let is_migration = name.len() > 19
                && name.ends_with(".sql")
                && name.as_bytes()[..14].iter().all(u8::is_ascii_digit)
                && name.as_bytes()[14] == b'_';
            is_migration.then(|| {
                let sql = std::fs::read_to_string(&path).expect("read a migration");
                (name, sql)
            })
        })
        .collect();
    files.sort();
    assert!(
        !files.is_empty(),
        "no migrations found in {}",
        dir.display()
    );
    files
}
