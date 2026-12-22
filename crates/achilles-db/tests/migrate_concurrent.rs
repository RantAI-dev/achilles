#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Several migrators race on one fresh database, as the achilles-auth fixtures do when every test
//! calls `achilles_db::migrate` on the same `TEST_DATABASE_URL` (`--features pg-tests`).
//!
//! The migrations include `CREATE INDEX CONCURRENTLY`, which waits for every older snapshot. A
//! migrator that waits for sqlx's advisory lock inside a statement holds such a snapshot, so the
//! index build and the waiters deadlocked, and a failed build left `idx_outbox_events_pending_id`
//! behind with no migration row.

use std::str::FromStr;
use std::time::Duration;

use achilles_core::config::DbConfig;
use achilles_db::{Db, DbError, migrate};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions};
use uuid::Uuid;

const MIGRATORS: usize = 8;
const ROUNDS: usize = 3;

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn racing_first_migrations_of_a_fresh_database_all_succeed() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await
        .expect("connect to TEST_DATABASE_URL");
    for _ in 0..ROUNDS {
        let name = format!("achilles_migrate_race_{}", Uuid::now_v7().simple());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create a fresh database");
        let db_url = options.clone().database(&name).to_url_lossy().to_string();
        let racers: Vec<_> = (0..MIGRATORS)
            .map(|_| {
                let url = db_url.clone();
                tokio::spawn(async move {
                    let db = Db::connect_lazy(&DbConfig {
                        url,
                        max_connections: 5,
                        acquire_timeout: Duration::from_secs(30),
                    })
                    .expect("parse the database URL");
                    migrate(&db).await.map_err(|err| err.to_string())
                })
            })
            .collect();
        let mut failures = Vec::new();
        for racer in racers {
            match racer.await {
                Ok(Ok(_applied)) => {}
                Ok(Err(err)) => failures.push(err),
                Err(err) => failures.push(format!("migrator task panicked: {err}")),
            }
        }
        sqlx::raw_sql(AssertSqlSafe(format!(
            "DROP DATABASE \"{name}\" WITH (FORCE)"
        )))
        .execute(&admin)
        .await
        .expect("drop the fresh database");
        assert!(
            failures.is_empty(),
            "{} of {MIGRATORS} migrators on one fresh database failed: {failures:?}",
            failures.len()
        );
    }
}

/// `ACHILLES_DB_MAX_CONNECTIONS` accepts 1, and a single pooled connection must still migrate.
#[tokio::test(flavor = "multi_thread")]
async fn migrate_succeeds_with_a_single_pooled_connection() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await
        .expect("connect to TEST_DATABASE_URL");
    let name = format!("achilles_migrate_single_{}", Uuid::now_v7().simple());
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
        .execute(&admin)
        .await
        .expect("create a fresh database");
    let db = Db::connect_lazy(&DbConfig {
        url: options.clone().database(&name).to_url_lossy().to_string(),
        max_connections: 1,
        acquire_timeout: Duration::from_secs(10),
    })
    .expect("parse the database URL");
    let applied = migrate(&db).await;
    // Both Empty Trash indexes build concurrently and land valid.
    let indexes: Vec<(String, bool)> = sqlx::query_as(
        "SELECT indexrelid::regclass::text, indisvalid FROM pg_index \
         WHERE indrelid = 'workspace_assets'::regclass \
           AND indexrelid::regclass::text LIKE '%trashed_at%' \
         ORDER BY 1",
    )
    .fetch_all(db.pool())
    .await
    .expect("read the built indexes");
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE \"{name}\" WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .expect("drop the fresh database");
    assert!(
        applied.is_ok(),
        "migrate with one pooled connection: {applied:?}"
    );
    assert!(
        indexes.iter().any(|(name, valid)| name
            .contains("idx_workspace_assets_org_owner_trashed_at")
            && *valid),
        "the owner trashed index built valid: {indexes:?}"
    );
    assert!(
        indexes.iter().any(|(name, valid)| name
            .contains("idx_workspace_assets_org_space_trashed_at")
            && *valid),
        "the space trashed index built valid: {indexes:?}"
    );
}

/// A server that never answers must not hang the first start. The listener takes the TCP connection
/// into its backlog and never reads the PostgreSQL startup message.
#[tokio::test]
async fn migrate_gives_up_when_the_server_never_answers() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a silent listener");
    let port = listener.local_addr().expect("listener address").port();
    let db = Db::connect_lazy(&DbConfig {
        url: format!("postgres://achilles:achilles@127.0.0.1:{port}/achilles_test"),
        max_connections: 1,
        acquire_timeout: Duration::from_millis(500),
    })
    .expect("parse the database URL");
    let outcome = tokio::time::timeout(Duration::from_secs(20), migrate(&db)).await;
    drop(listener);
    match outcome {
        Ok(result) => assert!(
            matches!(result, Err(DbError::Timeout)),
            "expected a timeout, got {result:?}"
        ),
        Err(_) => panic!("migrate did not return within 20 s of an unanswered connect"),
    }
}
