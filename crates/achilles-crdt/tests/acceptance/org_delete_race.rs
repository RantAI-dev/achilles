//! Organization deletes race writes to one of the organization's assets: the first append, a
//! compaction of an asset with pending updates, a checkpoint that promotes a working snapshot, and
//! the purge of an asset whose snapshot pins a blob. The delete locks the organization row, then the
//! asset and head rows through its cascade. A write that locks an asset or head row before the
//! organization row deadlocks with it (40P01), because its foreign-key checks lock the organization.
//! Each test races many times and fails on any deadlock.

use std::fmt::Debug;
use std::future::Future;
use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{AssetPurgeHook, StorageHookError};
use achilles_crdt::{
    CompactKind, CompactOutcome, CrdtError, CrdtPurgeHook, CrdtStore, INITIAL_GENERATION,
};
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use crate::compaction_support;
use crate::support::{self, HeadSeed, Snap, TestDb};

/// Races for the first append. Each race makes its own organization, so every race starts cold.
const APPEND_RACES: usize = 200;
/// Races for compaction. The deadlock is rarer there, so the run needs more races to fail reliably.
const COMPACTION_RACES: usize = 500;
/// Races for the checkpoint that promotes a working snapshot.
const PROMOTE_RACES: usize = 300;
/// Races for the purge. Each one has a pinned blob, so the purge schedules a reclaim job.
const PURGE_RACES: usize = 300;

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
        expect_delete_ok(race, delete);
        expect_crdt_write(race, write);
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
        expect_delete_ok(race, delete);
        expect_crdt_write(race, write);
        assert_no_rows_left(&db.pool, org, COMPACTION_TABLES, race).await;
    }
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_checkpoint_promotion_never_deadlock() {
    let db = TestDb::new().await;
    let store = Arc::new(compaction_support::store(&db.pool));
    for race in 0..PROMOTE_RACES {
        let org = support::org(&db.pool).await;
        let owner = support::member(&db.pool, org).await;
        let asset = support::asset(&db.pool, org, owner, "doc").await;
        let update = support::key_update("race", &race.to_string());
        store
            .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
            .await
            .expect("seed the head");
        // A working snapshot with no pending update: the checkpoint promotes it, not merges it.
        store
            .compact(asset, CompactKind::Working)
            .await
            .expect("the working snapshot");
        let promoter = store.clone();
        let (write, delete) = race_delete(&db.pool, org, move || async move {
            promoter.compact(asset, CompactKind::Checkpoint).await
        })
        .await;
        expect_delete_ok(race, delete);
        match write {
            Ok(CompactOutcome::Promoted { .. } | CompactOutcome::Gone)
            | Err(CrdtError::AssetNotFound) => {}
            Err(CrdtError::Db(err)) => panic!(
                "race {race}: the checkpoint failed with SQLSTATE {:?}: {err}",
                support::sqlstate(&err)
            ),
            Err(other) => panic!("race {race}: the checkpoint failed: {other:?}"),
            Ok(other) => panic!("race {race}: the checkpoint did not promote: {other:?}"),
        }
        assert_no_rows_left(&db.pool, org, COMPACTION_TABLES, race).await;
    }
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_purge_never_deadlock() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    for race in 0..PURGE_RACES {
        let org = support::org(&db.pool).await;
        let owner = support::member(&db.pool, org).await;
        let asset = support::asset(&db.pool, org, owner, "doc").await;
        // A head, an update and a checkpoint that pins a blob. The purge removes the rows and
        // schedules a reclaim job for the blob, which inserts a row with a foreign key to the org.
        let blob = support::blob(&db.pool, org, 500).await;
        let checkpoint =
            support::insert_snapshot(&db.pool, &Snap::new(org, asset, "checkpoint", 100)).await;
        support::insert_head(
            &db.pool,
            org,
            asset,
            HeadSeed {
                generation: 1,
                last_seq: 1,
                compacted_seq: 0,
                current: Some(checkpoint),
            },
        )
        .await;
        support::try_insert_update(
            &db.pool,
            org,
            asset,
            1,
            1,
            &support::key_update("race", "1"),
        )
        .await
        .expect("the update");
        support::insert_pin(&db.pool, org, asset, checkpoint, blob).await;

        let purging = pool.clone();
        let (write, delete) = race_delete(&db.pool, org, move || async move {
            let mut tx = purging.begin().await.expect("begin the purge");
            CrdtPurgeHook
                .purge_asset(&mut *tx, org, asset, AssetKind::Doc)
                .await?;
            tx.commit().await.expect("commit the purge");
            Ok::<(), StorageHookError>(())
        })
        .await;
        expect_delete_ok(race, delete);
        // The hook returns Ok in both orders: with the organization already gone it has nothing to do.
        if let Err(err) = write {
            panic!(
                "race {race}: the purge failed (retryable: {}): {}",
                err.is_retryable, err.message
            );
        }
        assert_no_rows_left(
            &db.pool,
            org,
            &[
                "crdt_heads",
                "crdt_updates",
                "crdt_snapshots",
                "crdt_snapshot_blob_pins",
            ],
            race,
        )
        .await;
    }
    db.finish().await;
}

/// The tables a compaction, or a checkpoint, leaves rows in.
const COMPACTION_TABLES: &[&str] = &[
    "crdt_heads",
    "crdt_updates",
    "crdt_snapshots",
    "crdt_snapshot_payloads",
];

/// Starts `write` and `DELETE FROM organizations` for `org` at the same moment, and returns both
/// results. The write runs in its own task, so its future must be `'static`.
async fn race_delete<T, E, F, Fut>(
    pool: &PgPool,
    org: Uuid,
    write: F,
) -> (Result<T, E>, Result<u64, sqlx::Error>)
where
    T: Send + 'static,
    E: Send + 'static,
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T, E>> + Send + 'static,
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

/// The delete always succeeds: it waits for the write, or the write waits for it.
fn expect_delete_ok(race: usize, delete: Result<u64, sqlx::Error>) {
    match delete {
        Ok(rows) => assert_eq!(rows, 1, "race {race}: the organization row"),
        Err(err) => panic!(
            "race {race}: the delete failed with SQLSTATE {:?}: {err}",
            support::sqlstate(&err)
        ),
    }
}

/// A CRDT write lands first, or finds the organization gone and refuses as a missing asset. Any
/// other error, such as a 40P01 deadlock, fails the race.
fn expect_crdt_write<T: Debug>(race: usize, write: Result<T, CrdtError>) {
    match write {
        Ok(_) | Err(CrdtError::AssetNotFound) => {}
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
