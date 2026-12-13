#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `achilles_db::begin_request` against PostgreSQL (W3-59): each request transaction carries a
//! 5 s `lock_timeout` that ends with the transaction, and a deadlock between two such
//! transactions still surfaces as SQLSTATE 40P01. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::sync::Notify;

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use pg::TestDb;

/// A fresh pool of `max_connections` to the database `db` owns.
async fn pool_for(db: &TestDb, max_connections: u32) -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    PgPoolOptions::new()
        .max_connections(max_connections)
        .connect_with(options.database(db.db_name()))
        .await
        .expect("connect a pool to the test database")
}

#[tokio::test]
async fn begin_request_sets_lock_timeout_for_the_transaction_only() {
    let db = TestDb::new().await;
    let pool = pool_for(&db, 1).await;

    let tx = achilles_db::begin_request(&pool)
        .await
        .expect("begin a request transaction");
    let inside: String = sqlx::query_scalar("SHOW lock_timeout")
        .fetch_one(&mut *tx)
        .await
        .expect("show lock_timeout inside the transaction");
    assert_eq!(inside, "5s");
    tx.commit().await.expect("commit the request transaction");

    // One-connection pool: this is the same connection, back to the server default.
    let after: String = sqlx::query_scalar("SHOW lock_timeout")
        .fetch_one(&pool)
        .await
        .expect("show lock_timeout after the commit");
    assert_eq!(after, "0");

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_deadlock_between_request_transactions_is_40p01_not_a_lock_timeout() {
    let db = TestDb::new().await;
    let pool = Arc::new(pool_for(&db, 2).await);
    sqlx::query(
        "CREATE TABLE request_tx_deadlock_probe (id integer PRIMARY KEY, note text NOT NULL)",
    )
    .execute(&*pool)
    .await
    .expect("create the probe table");
    sqlx::query("INSERT INTO request_tx_deadlock_probe (id, note) VALUES (1, 'one'), (2, 'two')")
        .execute(&*pool)
        .await
        .expect("seed the probe rows");

    // Each side locks its first row, signals, then locks the other row: the second waits on the
    // first side's row, and the deadlock detector names a victim after `deadlock_timeout`.
    let a_locked = Arc::new(Notify::new());
    let b_locked = Arc::new(Notify::new());
    let run = |first: i32, second: i32, mine: Arc<Notify>, theirs: Arc<Notify>| {
        let pool = Arc::clone(&pool);
        async move {
            let mut tx = achilles_db::begin_request(&pool)
                .await
                .expect("begin a request transaction");
            sqlx::query_scalar::<_, i32>(
                "SELECT id FROM request_tx_deadlock_probe WHERE id = $1 FOR UPDATE",
            )
            .bind(first)
            .fetch_one(&mut *tx)
            .await
            .expect("lock the first row");
            mine.notify_one();
            theirs.notified().await;
            let outcome = sqlx::query_scalar::<_, i32>(
                "SELECT id FROM request_tx_deadlock_probe WHERE id = $1 FOR UPDATE",
            )
            .bind(second)
            .fetch_optional(&mut *tx)
            .await;
            match outcome {
                Ok(_) => {
                    tx.commit().await.expect("commit the surviving transaction");
                    None
                }
                Err(err) => {
                    let _ = tx.rollback().await;
                    Some(err)
                }
            }
        }
    };

    let side_a = tokio::spawn(run(1, 2, Arc::clone(&a_locked), Arc::clone(&b_locked)));
    let side_b = tokio::spawn(run(2, 1, Arc::clone(&b_locked), Arc::clone(&a_locked)));
    let joined = tokio::time::timeout(Duration::from_secs(20), async {
        (
            side_a.await.expect("side a finishes"),
            side_b.await.expect("side b finishes"),
        )
    })
    .await
    .expect("the deadlock resolves within 20s");

    let codes: Vec<Option<String>> = [joined.0, joined.1]
        .iter()
        .map(|outcome| {
            outcome.as_ref().map(|err| {
                err.as_database_error()
                    .and_then(|db| db.code())
                    .unwrap_or_default()
            })
        })
        .collect();
    assert!(
        codes
            .iter()
            .filter(|code| code.as_deref() == Some("40P01"))
            .count()
            == 1,
        "exactly one side must fail with 40P01, got {codes:?}"
    );
    assert!(
        codes.iter().all(|code| code.as_deref() != Some("55P03")),
        "no side may fail with a lock timeout (55P03), got {codes:?}"
    );

    pool.close().await;
    db.finish().await;
}
