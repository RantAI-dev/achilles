//! Acceptance items 16 and 17 of plan section 5, and the purge half of item 14: the quota
//! contributor and the purge hook. The two name tests run real code; the others panic in todo!()
//! until slice A lands the bodies. Written by slice TA before the build; do not edit to make a test
//! pass.

use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{AssetPurgeHook, StorageQuotaContributor};
use achilles_crdt::{CrdtPurgeHook, CrdtQuotaContributor};
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{self, HeadSeed, Snap, TestDb};

/// The `blob.reclaim` jobs of `org`, as the blob ids they name.
async fn reclaim_jobs(pool: &PgPool, org: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT payload->>'blobId' FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim'",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[test]
fn both_hooks_are_named_crdt() {
    assert_eq!(CrdtQuotaContributor.name(), "crdt");
    assert_eq!(CrdtPurgeHook.name(), "crdt");
}

#[tokio::test]
async fn quota_sums_every_snapshot_and_each_distinct_pinned_blob_once() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;

    let working = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 1_000)).await;
    let checkpoint =
        support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 2_000)).await;
    let named = support::insert_snapshot(
        pool,
        &Snap::new(org, asset, "checkpoint", 3_000)
            .named("Release 1.0")
            .in_s3(),
    )
    .await;

    // Two distinct blobs of equal size count twice; a blob pinned by two snapshots counts once.
    let first = support::blob(pool, org, 500).await;
    let second = support::blob(pool, org, 500).await;
    let shared = support::blob(pool, org, 700).await;
    support::blob(pool, org, 9_999).await;
    support::insert_pin(pool, org, asset, working, first).await;
    support::insert_pin(pool, org, asset, checkpoint, second).await;
    support::insert_pin(pool, org, asset, checkpoint, shared).await;
    support::insert_pin(pool, org, asset, named, shared).await;

    // Another org's snapshot and blob never count.
    let other_org = support::org(pool).await;
    let other_owner = support::member(pool, other_org).await;
    let other_asset = support::asset(pool, other_org, other_owner, "doc").await;
    let other_snapshot = support::insert_snapshot(
        pool,
        &Snap::new(other_org, other_asset, "checkpoint", 4_096),
    )
    .await;
    let other_blob = support::blob(pool, other_org, 4_096).await;
    support::insert_pin(pool, other_org, other_asset, other_snapshot, other_blob).await;

    let mut conn = pool.acquire().await.unwrap();
    let used = CrdtQuotaContributor
        .used_bytes(&mut *conn, org)
        .await
        .expect("the quota reads");
    assert_eq!(used, (1_000 + 2_000 + 3_000) + (500 + 500 + 700));
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn quota_completes_under_a_head_lock_and_takes_no_row_lock() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let snapshot = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 10)).await;
    support::insert_head(
        pool,
        org,
        asset,
        HeadSeed {
            current: Some(snapshot),
            ..HeadSeed::empty()
        },
    )
    .await;

    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crdt_heads WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .execute(&mut *holder)
        .await
        .unwrap();

    let mut reader = pool.begin().await.unwrap();
    let used = tokio::time::timeout(
        Duration::from_secs(5),
        CrdtQuotaContributor.used_bytes(&mut *reader, org),
    )
    .await
    .expect("the quota waited on the head lock")
    .expect("the quota reads");
    assert_eq!(used, 10);

    let row_locks: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_locks \
         WHERE pid = pg_backend_pid() AND locktype = 'relation' \
           AND mode IN ('RowShareLock', 'RowExclusiveLock', 'ShareUpdateExclusiveLock', \
                        'ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock') \
           AND relation IN (SELECT c.oid FROM pg_class c WHERE c.relname IN \
                ('crdt_heads', 'crdt_snapshots', 'crdt_snapshot_payloads', \
                 'crdt_snapshot_blob_pins', 'crdt_updates', 'blobs'))",
    )
    .fetch_one(&mut *reader)
    .await
    .unwrap();
    assert_eq!(row_locks, 0, "the quota took a row-level lock");
    reader.rollback().await.unwrap();
    holder.rollback().await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn purge_removes_the_crdt_rows_and_schedules_reclaim_for_every_removed_pin() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let doomed = support::asset(pool, org, owner, "doc").await;
    let kept = support::asset(pool, org, owner, "doc").await;

    let only_doomed = support::blob(pool, org, 500).await;
    let shared = support::blob(pool, org, 600).await;

    let working = support::insert_snapshot(pool, &Snap::new(org, doomed, "working", 4)).await;
    support::insert_payload(pool, org, doomed, working, b"abcd").await;
    let checkpoint = support::insert_snapshot(pool, &Snap::new(org, doomed, "checkpoint", 4)).await;
    support::insert_payload(pool, org, doomed, checkpoint, b"efgh").await;
    support::insert_head(
        pool,
        org,
        doomed,
        HeadSeed {
            generation: 1,
            last_seq: 1,
            compacted_seq: 0,
            current: Some(checkpoint),
        },
    )
    .await;
    support::try_insert_update(pool, org, doomed, 1, 1, &support::key_update("a", "1"))
        .await
        .unwrap();
    support::insert_pin(pool, org, doomed, checkpoint, only_doomed).await;
    support::insert_pin(pool, org, doomed, checkpoint, shared).await;

    // The other asset of the org pins the shared blob. The purge still schedules it (a pin check
    // would race with a concurrent purge of the other asset); the job keeps a pinned blob.
    let kept_snapshot =
        support::insert_snapshot(pool, &Snap::new(org, kept, "checkpoint", 4)).await;
    support::insert_pin(pool, org, kept, kept_snapshot, shared).await;

    let mut tx = pool.begin().await.unwrap();
    CrdtPurgeHook
        .purge_asset(&mut *tx, org, doomed, AssetKind::Doc)
        .await
        .expect("the purge succeeds");
    tx.commit().await.unwrap();

    assert_eq!(support::rows(pool, "crdt_heads", org).await, 0);
    assert_eq!(support::rows(pool, "crdt_updates", org).await, 0);
    assert_eq!(support::rows(pool, "crdt_snapshot_payloads", org).await, 0);
    assert_eq!(
        support::rows(pool, "crdt_snapshots", org).await,
        1,
        "the kept asset's snapshot"
    );
    assert_eq!(
        support::rows(pool, "crdt_snapshot_blob_pins", org).await,
        1,
        "the kept pin"
    );
    let mut jobs = reclaim_jobs(pool, org).await;
    jobs.sort();
    let mut expected = vec![only_doomed.to_string(), shared.to_string()];
    expected.sort();
    assert_eq!(jobs, expected);

    // Item 14: with its CRDT rows purged, the asset row can go.
    let deleted = sqlx::query("DELETE FROM workspace_assets WHERE id = $1")
        .bind(doomed)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(deleted.rows_affected(), 1);
    db.finish().await;
}

#[tokio::test]
async fn purge_of_an_asset_without_crdt_rows_does_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let bare = support::asset(pool, org, owner, "doc").await;

    let mut tx = pool.begin().await.unwrap();
    CrdtPurgeHook
        .purge_asset(&mut *tx, org, bare, AssetKind::Doc)
        .await
        .expect("a bare asset purges");
    tx.commit().await.unwrap();
    assert!(reclaim_jobs(pool, org).await.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn purge_runs_for_every_asset_kind() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    for kind in AssetKind::ALL {
        let asset = support::asset(pool, org, owner, kind.as_str()).await;
        let snapshot =
            support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;
        support::insert_head(
            pool,
            org,
            asset,
            HeadSeed {
                current: Some(snapshot),
                ..HeadSeed::empty()
            },
        )
        .await;
        let mut tx = pool.begin().await.unwrap();
        CrdtPurgeHook
            .purge_asset(&mut *tx, org, asset, kind)
            .await
            .unwrap_or_else(|err| panic!("purge of a {kind:?} asset failed: {err}"));
        tx.commit().await.unwrap();
        assert_eq!(
            support::rows(pool, "crdt_heads", org).await,
            0,
            "after {kind:?}"
        );
    }
    db.finish().await;
}
