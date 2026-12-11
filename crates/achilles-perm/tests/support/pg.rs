//! A fresh PostgreSQL database per test, with every `migrations/*.sql` applied in name order.
//! Shared by the `pg-tests` targets of achilles-perm and achilles-audit (`#[path]` include).
//! Written by the lead before the build; do not edit to make a test pass.

use std::path::Path;
use std::str::FromStr;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

#[path = "db_guard.rs"]
mod db_guard;

pub use db_guard::DbGuard;

pub struct TestDb {
    pub pool: PgPool,
    admin: PgPool,
    name: String,
    guard: DbGuard,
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
        // Tracked before the CREATE, so a panic anywhere below (pool connect included)
        // still drops the database while unwinding; `finish` disarms the guard.
        let mut guard = DbGuard::new(options.clone());
        guard.track(name.clone());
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
        Self {
            pool,
            admin,
            name,
            guard,
        }
    }

    /// The name of the database this test owns.
    pub fn db_name(&self) -> &str {
        &self.name
    }

    /// Drops the database and disarms the guard. A test that panics before this still drops
    /// the database: the guard owns the name from creation and drops it while unwinding.
    pub async fn finish(self) {
        self.pool.close().await;
        let name = self.db_name().to_owned();
        let mut guard = self.guard;
        let failures = guard.drop_all(&self.admin).await;
        guard.disarm();
        assert!(
            failures.is_empty(),
            "drop the test database {name}: {failures:?}"
        );
    }
}

/// A database with every migration applied, named for a digest of the migrations' names and
/// contents, built once and copied by every test: applying the migrations took about 5 s per
/// test, a copy takes under 1 s. Test processes start at once, so each builder builds under a
/// name of its own and renames it when done; nobody ever copies a half-built template (see
/// `build_template`). A migration that stores `pg_current_xact_id()` (the notify consumer's
/// cursor) keeps the xid of the template build; a copy starts with no outbox rows, so every row a
/// test writes is still above it. A template left by older migrations stays until someone drops
/// it, like a database a panicking test leaves; `scripts/test-db-clean.sh` lists and drops them.
pub async fn migrated_template(admin: &PgPool, options: &PgConnectOptions) -> String {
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
    build_template(admin, options, &name, files).await
}

/// Builds the template `name` from `files` unless it exists, and returns `name`.
///
/// Each builder builds under `<name>_b_<8 random hex>`, so no builder ever drops another's build,
/// whichever database its TEST_DATABASE_URL names. The advisory lock is per database: it stops
/// builders that share a database from doing the work twice. When two builders on different
/// databases finish, the first rename wins; the second finds `name` taken, drops its own build
/// and uses the template that exists.
pub async fn build_template(
    admin: &PgPool,
    options: &PgConnectOptions,
    name: &str,
    files: Vec<(String, String)>,
) -> String {
    // A session lock, so lock, check, build and unlock must use one connection. Dropping
    // `conn` does not release it: a pooled connection returns to the pool still holding the
    // lock. The explicit unlock below releases it; on a panic the lock stays held until the
    // caller's pool is dropped and its sessions end.
    let mut conn = admin.acquire().await.expect("acquire the admin connection");
    sqlx::query("SELECT pg_advisory_lock(hashtext('achilles_tmpl'))")
        .execute(&mut *conn)
        .await
        .expect("take the template lock");
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
            .bind(name)
            .fetch_one(&mut *conn)
            .await
            .expect("look for the template");
    if !exists {
        // The suffix is random, so this name is new: a leftover from a killed build never matches.
        let suffix = Uuid::now_v7().simple().to_string();
        let building = format!("{name}_b_{}", &suffix[24..]);
        // Tracked before the CREATE, so a panic anywhere below (the CREATE included)
        // drops the build while unwinding; `IF EXISTS` makes a failed CREATE harmless.
        // The explicit drop on the error path below stays as the first attempt (on this
        // builder's own connection); the guard retries if it failed.
        let mut guard = DbGuard::new(options.clone());
        guard.track(building.clone());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{building}\"")))
            .execute(&mut *conn)
            .await
            .expect("start building the template");
        // Every failure after the CREATE DATABASE is this builder's own, and the `_b_` name is
        // owned by nobody else, so drop the build (best effort) before panicking instead of
        // leaving a half-built database for the next run to trip over.
        if let Err(msg) = apply_and_publish(&mut conn, options, name, &building, files).await {
            let _ = sqlx::raw_sql(AssertSqlSafe(format!(
                "DROP DATABASE IF EXISTS \"{building}\" WITH (FORCE)"
            )))
            .execute(&mut *conn)
            .await;
            panic!("{msg}");
        }
        // Published under `name`, or dropped after losing the rename race: either way the
        // build database this guard tracked no longer exists under `building`.
        guard.disarm();
    }
    sqlx::query("SELECT pg_advisory_unlock(hashtext('achilles_tmpl'))")
        .execute(&mut *conn)
        .await
        .expect("release the template lock");
    name.to_owned()
}

/// Applies `files` to this builder's build database `building` and renames it to `name`. `Err`
/// carries the panic message, and the caller drops `building` before panicking: every failure
/// after the CREATE DATABASE must clean up this builder's own build. Losing the rename race is
/// success: another builder published `name`, this one drops its own build and uses the
/// published template.
async fn apply_and_publish(
    conn: &mut sqlx::PgConnection,
    options: &PgConnectOptions,
    name: &str,
    building: &str,
    files: Vec<(String, String)>,
) -> Result<(), String> {
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone().database(building))
        .await
        .map_err(|err| format!("connect to the template build: {err}"))?;
    for (file, sql) in files {
        if let Err(err) = sqlx::raw_sql(AssertSqlSafe(sql)).execute(&pool).await {
            // A failed migration is a bug in the migrations, not a killed process. Close the pool
            // first, so the caller's DROP DATABASE ... WITH (FORCE) has nothing to wait for.
            pool.close().await;
            return Err(format!("migration {file} failed: {err}"));
        }
    }
    // A rename, and every copy, fails while anyone is connected to the database. Closing the
    // pool does not wait for its backend to exit, so wait for that, and refuse new connections.
    pool.close().await;
    sqlx::query("SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1")
        .bind(building)
        .execute(&mut *conn)
        .await
        .map_err(|err| format!("end the template build's connections: {err}"))?;
    sqlx::raw_sql(AssertSqlSafe(format!(
        "ALTER DATABASE \"{building}\" ALLOW_CONNECTIONS false"
    )))
    .execute(&mut *conn)
    .await
    .map_err(|err| format!("close the template build to connections: {err}"))?;
    let renamed = sqlx::raw_sql(AssertSqlSafe(format!(
        "ALTER DATABASE \"{building}\" RENAME TO \"{name}\""
    )))
    .execute(&mut *conn)
    .await;
    match renamed {
        Ok(_) => Ok(()),
        Err(err) => {
            // Another builder on another database may have published `name` first; use its
            // template. A rename that arrives after the winner commits fails with 42P04, but
            // two renames in flight together pass the existence check and collide on
            // pg_database_datname_index (23505), so the SQLSTATE alone cannot tell a lost race
            // from a real failure. `name` only appears through a finished builder's rename, so
            // an existing `name` after a failed rename means the race was lost.
            let published: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
                    .bind(name)
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap_or(false);
            if !published {
                return Err(format!("publish the template {name}: {err}"));
            }
            // The rename error is not returned here, so leave a trace for a real failure.
            eprintln!("lost the template rename race for {name}: {err}");
            sqlx::raw_sql(AssertSqlSafe(format!(
                "DROP DATABASE IF EXISTS \"{building}\" WITH (FORCE)"
            )))
            .execute(&mut *conn)
            .await
            .map(|_| ())
            .map_err(|err| format!("drop the template build that lost the race: {err}"))
        }
    }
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
