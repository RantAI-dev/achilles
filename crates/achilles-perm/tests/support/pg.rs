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
    /// Creates `achilles_test_<uuid>` next to `TEST_DATABASE_URL` and migrates it. Panics, so the
    /// test fails, when the variable is unset: a pg test never passes without a database.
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
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create the test database");
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect_with(options.database(&name))
            .await
            .expect("connect to the test database");
        for (file, sql) in migrations() {
            sqlx::raw_sql(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .unwrap_or_else(|err| panic!("migration {file} failed: {err}"));
        }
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
