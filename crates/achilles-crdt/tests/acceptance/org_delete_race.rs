//! Organization deletes race writes to one of the organization's assets: the first append, and a
//! compaction of an asset with pending updates. The delete locks the organization row, then the
//! asset and head rows through its cascade. A write that locks an asset or head row before the
//! organization row deadlocks with it (40P01), because its foreign-key checks lock the organization.
//! Each test races many times and fails on any deadlock.

use std::future::Future;
use std::sync::Arc;

use achilles_crdt::{CompactKind, CrdtError, CrdtStore, INITIAL_GENERATION};
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use crate::compaction_support;
use crate::support::{self, TestDb};

/// Races for the first append. Each race makes its own organization, so every race starts cold.
const APPEND_RACES: usize = 200;
/// Races for compaction. The deadlock is rarer there, so the run needs more races to fail reliably.
const COMPACTION_RACES: usize = 500;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_first_append_never_deadlock() {
    let db = TestDb::new().await;
    let store = Arc::new(CrdtStore::new(db.pool.clone()));
    for race in 0..APPEND_RACES {
        let org = support::org(&db.pool).await;
        let owner = support::member(&db.pool, org).await;
        let asset = support::asset(&db.pool, org, owner, "doc").await;
        let update = support::key_update("race", &race.to_string());
        let writer = store.clone();
        let (write, delete) = race_delete(&db.pool, org, move || async move {
            writer
                .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
                .await
                .map(|_| ())
        })
        .await;
        expect_no_deadlock(race, write, delete);
        assert_no_rows_left(&db.pool, org, &["crdt_heads", "crdt_updates"], race).await;
    }
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_compaction_never_deadlock() {
    let db = TestDb::new().await;
    let store = Arc::new(compaction_support::store(&db.pool));
    for race in 0..COMPACTION_RACES {
        let org = support::org(&db.pool).await;
        let owner = support::member(&db.pool, org).await;
        let asset = support::asset(&db.pool, org, owner, "doc").await;
        // A pending update, so the compaction has something to merge.
        let update = support::key_update("race", &race.to_string());
        store
            .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
            .await
            .expect("seed the head");
        let compactor = store.clone();
        let (write, delete) = race_delete(&db.pool, org, move || async move {
            compactor
                .compact(asset, CompactKind::Working)
                .await
                .map(|_| ())
        })
        .await;
        expect_no_deadlock(race, write, delete);
        assert_no_rows_left(
            &db.pool,
            org,
            &[
                "crdt_heads",
                "crdt_updates",
                "crdt_snapshots",
                "crdt_snapshot_payloads",
            ],
            race,
        )
        .await;
    }
    db.finish().await;
}

/// Starts `write` and `DELETE FROM organizations` for `org` at the same moment, and returns both
/// results. The write runs in its own task, so its future must be `'static`.
async fn race_delete<F, Fut>(
    pool: &PgPool,
    org: Uuid,
    write: F,
) -> (Result<(), CrdtError>, Result<u64, sqlx::Error>)
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<(), CrdtError>> + Send + 'static,
{
    let start = Arc::new(Barrier::new(2));
    let writing = write();
    let writer = tokio::spawn({
        let start = start.clone();
        async move {
            start.wait().await;
            writing.await
        }
    });
    let deleter = tokio::spawn({
        let (pool, start) = (pool.clone(), start.clone());
        async move {
            start.wait().await;
            sqlx::query("DELETE FROM organizations WHERE id = $1")
                .bind(org)
                .execute(&pool)
                .await
                .map(|done| done.rows_affected())
        }
    });
    (
        writer.await.expect("write task"),
        deleter.await.expect("delete task"),
    )
}

/// The delete always succeeds: it waits for the write, or the write waits for it. The write either
/// lands first, or finds the organization gone and refuses. A database error from the write, such
/// as 40P01, fails the race.
fn expect_no_deadlock(race: usize, write: Result<(), CrdtError>, delete: Result<u64, sqlx::Error>) {
    match delete {
        Ok(rows) => assert_eq!(rows, 1, "race {race}: the organization row"),
        Err(err) => panic!(
            "race {race}: the delete failed with SQLSTATE {:?}: {err}",
            support::sqlstate(&err)
        ),
    }
    match write {
        Ok(()) | Err(CrdtError::AssetNotFound) => {}
        Err(CrdtError::Db(err)) => panic!(
            "race {race}: the write failed with SQLSTATE {:?}: {err}",
            support::sqlstate(&err)
        ),
        Err(other) => panic!("race {race}: the write failed: {other:?}"),
    }
}

/// After both finished, no row of `tables` is left for the organization.
async fn assert_no_rows_left(pool: &PgPool, org: Uuid, tables: &[&str], race: usize) {
    for &table in tables {
        assert_eq!(
            support::rows(pool, table, org).await,
            0,
            "race {race}: {table}"
        );
    }
}
