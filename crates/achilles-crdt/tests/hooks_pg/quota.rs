//! Quota contributor tests using plain SQL rows.

use std::time::Duration;

use achilles_core::workspace_hooks::{AssetPurgeHook, StorageQuotaContributor};
use achilles_crdt::{CrdtPurgeHook, CrdtQuotaContributor};

use crate::support::{self, HeadSeed, Snap, TestDb};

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
async fn quota_skips_pinned_blobs_counted_by_file_refs_or_reservations() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let snap = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 1_000)).await;

    let unshared = support::blob(pool, org, 300).await;
    let with_ref = support::blob(pool, org, 500).await;
    let with_reservation = support::blob(pool, org, 700).await;
    let with_both = support::blob(pool, org, 1_100).await;

    for blob in [unshared, with_ref, with_reservation, with_both] {
        support::insert_pin(pool, org, asset, snap, blob).await;
    }
    support::insert_blob_ref(pool, org, with_ref, 500, 1, 0).await;
    support::insert_upload_reservation(pool, org, with_reservation, 700).await;
    support::insert_blob_ref(pool, org, with_both, 1_100, 0, 1).await;
    support::insert_upload_reservation(pool, org, with_both, 1_100).await;

    let mut conn = pool.acquire().await.unwrap();
    let used = CrdtQuotaContributor
        .used_bytes(&mut *conn, org)
        .await
        .expect("the quota reads");
    assert_eq!(used, 1_000 + 300);
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn quota_skips_a_blob_counted_by_a_trashed_file_ref_without_a_reservation() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let snap = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 1_000)).await;

    let trashed_only = support::blob(pool, org, 500).await;
    let unshared = support::blob(pool, org, 300).await;
    support::insert_pin(pool, org, asset, snap, trashed_only).await;
    support::insert_pin(pool, org, asset, snap, unshared).await;
    // The only file reference is a trashed file; there is no upload reservation.
    support::insert_blob_ref(pool, org, trashed_only, 500, 0, 1).await;

    let mut conn = pool.acquire().await.unwrap();
    let used = CrdtQuotaContributor
        .used_bytes(&mut *conn, org)
        .await
        .expect("the quota reads");
    assert_eq!(used, 1_000 + 300);
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn quota_ignores_other_orgs_and_returns_zero_when_empty() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let empty_org = support::org(pool).await;
    let other_org = support::org(pool).await;
    let other_owner = support::member(pool, other_org).await;
    let other_asset = support::asset(pool, other_org, other_owner, "doc").await;
    let other_snapshot = support::insert_snapshot(
        pool,
        &Snap::new(other_org, other_asset, "checkpoint", 4_096),
    )
    .await;
    let other_blob = support::blob(pool, other_org, 2_048).await;
    support::insert_pin(pool, other_org, other_asset, other_snapshot, other_blob).await;

    let mut conn = pool.acquire().await.unwrap();
    let used = CrdtQuotaContributor
        .used_bytes(&mut *conn, empty_org)
        .await
        .expect("the quota reads");
    assert_eq!(used, 0);

    let other_used = CrdtQuotaContributor
        .used_bytes(&mut *conn, other_org)
        .await
        .expect("other org quota reads");
    assert_eq!(other_used, 4_096 + 2_048);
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
