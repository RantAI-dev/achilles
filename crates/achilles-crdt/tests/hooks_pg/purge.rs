//! Purge hook tests using plain SQL rows, including lock order and org-delete races.

use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::AssetPurgeHook;
use achilles_crdt::CrdtPurgeHook;
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{self, HeadSeed, Snap, TestDb};

async fn run_purge_hook(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    kind: AssetKind,
) -> Result<(), achilles_core::workspace_hooks::StorageHookError> {
    let mut tx = pool.begin().await.unwrap();
    CrdtPurgeHook
        .lock_before_storage(&mut *tx, org, asset, kind)
        .await?;
    CrdtPurgeHook
        .purge_asset(&mut *tx, org, asset, kind)
        .await?;
    tx.commit().await.unwrap();
    Ok(())
}

async fn seed_purgeable_doc(pool: &PgPool, org: Uuid, owner: Uuid) -> (Uuid, Uuid) {
    let asset = support::asset(pool, org, owner, "doc").await;
    let blob = support::blob(pool, org, 500).await;
    let checkpoint =
        support::insert_pg_snapshot_with_body(pool, org, asset, "checkpoint", b"efgh").await;
    support::insert_head(
        pool,
        org,
        asset,
        HeadSeed {
            generation: 1,
            last_seq: 1,
            compacted_seq: 0,
            current: Some(checkpoint),
            pending_count: 1,
            pending_bytes: 4,
        },
    )
    .await;
    support::insert_update(pool, org, asset, 1, 1, b"abcd").await;
    support::insert_pin(pool, org, asset, checkpoint, blob).await;
    (asset, blob)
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

    support::insert_pg_snapshot_with_body(pool, org, doomed, "working", b"abcd").await;
    let checkpoint =
        support::insert_pg_snapshot_with_body(pool, org, doomed, "checkpoint", b"efgh").await;
    support::insert_head(
        pool,
        org,
        doomed,
        HeadSeed {
            generation: 1,
            last_seq: 1,
            compacted_seq: 0,
            current: Some(checkpoint),
            pending_count: 1,
            pending_bytes: 4,
        },
    )
    .await;
    support::insert_update(pool, org, doomed, 1, 1, b"upd1").await;
    support::insert_pin(pool, org, doomed, checkpoint, only_doomed).await;
    support::insert_pin(pool, org, doomed, checkpoint, shared).await;

    // Another asset still pins `shared`. Both pins schedule reclaim; the reclaim job keeps the
    // blob that is still referenced and removes the unreferenced one.
    let kept_snapshot =
        support::insert_snapshot(pool, &Snap::new(org, kept, "checkpoint", 4)).await;
    support::insert_pin(pool, org, kept, kept_snapshot, shared).await;

    run_purge_hook(pool, org, doomed, AssetKind::Doc)
        .await
        .expect("the purge succeeds");

    assert_eq!(support::rows(pool, "crdt_heads", org).await, 0);
    assert_eq!(support::rows(pool, "crdt_updates", org).await, 0);
    assert_eq!(support::rows(pool, "crdt_snapshot_payloads", org).await, 0);
    assert_eq!(support::rows(pool, "crdt_snapshots", org).await, 1);
    assert_eq!(support::rows(pool, "crdt_snapshot_blob_pins", org).await, 1);

    let mut jobs = support::reclaim_jobs(pool, org).await;
    jobs.sort();
    let mut expected = vec![only_doomed.to_string(), shared.to_string()];
    expected.sort();
    assert_eq!(jobs, expected);

    // Run the reclaim jobs past their grace period.
    support::run_reclaim_jobs(pool, org).await;
    assert!(
        !support::blob_exists(pool, org, only_doomed).await,
        "blob that lost its last pin is reclaimed"
    );
    assert!(
        support::blob_exists(pool, org, shared).await,
        "blob still held by another snapshot survives reclaim"
    );

    let deleted = sqlx::query("DELETE FROM workspace_assets WHERE id = $1")
        .bind(doomed)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(deleted.rows_affected(), 1);
    db.finish().await;
}

#[tokio::test]
async fn purge_queues_orphan_key_for_keyed_snapshot_only() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;

    let keyed = Snap::new(org, asset, "checkpoint", 9)
        .named("Keyed")
        .in_s3();
    let keyed_key = keyed.key.clone().unwrap();
    support::insert_snapshot(pool, &keyed).await;
    let plain = support::insert_pg_snapshot_with_body(pool, org, asset, "working", b"abcd").await;
    support::insert_head(
        pool,
        org,
        asset,
        HeadSeed {
            current: Some(plain),
            ..HeadSeed::empty()
        },
    )
    .await;

    run_purge_hook(pool, org, asset, AssetKind::Doc)
        .await
        .expect("purge succeeds");

    assert_eq!(support::rows(pool, "crdt_snapshots", org).await, 0);
    assert_eq!(support::orphan_keys_with(pool, &keyed_key).await, 1);
    assert_eq!(
        support::rows(pool, "crdt_snapshot_orphan_keys", org).await,
        1
    );
    db.finish().await;
}

#[tokio::test]
async fn purge_schedules_one_reclaim_for_a_blob_pinned_by_two_snapshots_of_the_asset() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let (asset, blob) = seed_purgeable_doc(pool, org, owner).await;
    // The seeded checkpoint already pins `blob`; a second snapshot of the same asset pins it too.
    let second =
        support::insert_pg_snapshot_with_body(pool, org, asset, "checkpoint", b"ijkl").await;
    support::insert_pin(pool, org, asset, second, blob).await;

    run_purge_hook(pool, org, asset, AssetKind::Doc)
        .await
        .expect("the purge succeeds");

    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![blob.to_string()]
    );
    db.finish().await;
}

#[tokio::test]
async fn purge_of_an_asset_without_crdt_rows_does_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let bare = support::asset(pool, org, owner, "doc").await;

    run_purge_hook(pool, org, bare, AssetKind::Doc)
        .await
        .expect("a bare asset purges");
    assert!(support::reclaim_jobs(pool, org).await.is_empty());

    let missing_org = Uuid::now_v7();
    let missing_asset = Uuid::now_v7();
    run_purge_hook(pool, missing_org, missing_asset, AssetKind::Doc)
        .await
        .expect("a gone organization purges as a no-op");
    assert!(support::reclaim_jobs(pool, missing_org).await.is_empty());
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
        run_purge_hook(pool, org, asset, kind)
            .await
            .unwrap_or_else(|err| panic!("purge of a {kind:?} asset failed: {err}"));
        assert_eq!(
            support::rows(pool, "crdt_heads", org).await,
            0,
            "after {kind:?}"
        );
    }
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn purge_locks_organization_then_head_then_storage() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let (asset, _) = seed_purgeable_doc(pool, org, owner).await;
    sqlx::query("INSERT INTO workspace_org_storage (org_id) VALUES ($1)")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();

    // 1. Holding the organization row blocks lock_before_storage before it locks crdt_heads.
    {
        let locker_pool = support::server_pool(&db, "purge-lock-org", 2).await;
        let mut holder = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM organizations WHERE id = $1 FOR UPDATE")
            .bind(org)
            .fetch_one(&mut *holder)
            .await
            .unwrap();

        let task = tokio::spawn({
            let locker_pool = locker_pool.clone();
            async move {
                let mut tx = locker_pool.begin().await.unwrap();
                CrdtPurgeHook
                    .lock_before_storage(&mut *tx, org, asset, AssetKind::Doc)
                    .await
                    .unwrap();
                tx.rollback().await.unwrap();
            }
        });
        let pid = support::wait_for_app_lock_wait(pool, "purge-lock-org").await;
        assert!(
            !support::pid_holds_relation_lock(pool, pid, "crdt_heads").await,
            "lock_before_storage must lock organizations before crdt_heads"
        );
        holder.rollback().await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap();
        locker_pool.close().await;
    }

    // 2. Holding crdt_heads blocks lock_before_storage after it locks organizations and before
    //    workspace_org_storage.
    {
        let locker_pool = support::server_pool(&db, "purge-lock-head", 2).await;
        let mut holder = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM crdt_heads WHERE org_id = $1 AND asset_id = $2 FOR UPDATE")
            .bind(org)
            .bind(asset)
            .fetch_one(&mut *holder)
            .await
            .unwrap();

        let task = tokio::spawn({
            let locker_pool = locker_pool.clone();
            async move {
                let mut tx = locker_pool.begin().await.unwrap();
                CrdtPurgeHook
                    .lock_before_storage(&mut *tx, org, asset, AssetKind::Doc)
                    .await
                    .unwrap();
                tx.rollback().await.unwrap();
            }
        });
        let pid = support::wait_for_app_lock_wait(pool, "purge-lock-head").await;
        assert!(
            support::pid_holds_relation_lock(pool, pid, "organizations").await,
            "lock_before_storage must hold organizations before waiting on crdt_heads"
        );
        assert!(
            !support::pid_holds_relation_lock(pool, pid, "workspace_org_storage").await,
            "lock_before_storage must not lock workspace_org_storage before crdt_heads"
        );
        holder.rollback().await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap();
        locker_pool.close().await;
    }

    // 3. Holding workspace_org_storage does not block lock_before_storage.
    {
        let mut holder = pool.begin().await.unwrap();
        sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
            .bind(org)
            .fetch_one(&mut *holder)
            .await
            .unwrap();

        let mut tx = pool.begin().await.unwrap();
        tokio::time::timeout(
            Duration::from_secs(5),
            CrdtPurgeHook.lock_before_storage(&mut *tx, org, asset, AssetKind::Doc),
        )
        .await
        .expect("lock_before_storage must finish while workspace_org_storage is held")
        .unwrap();
        tx.rollback().await.unwrap();
        holder.rollback().await.unwrap();
    }
    db.finish().await;
}

/// A reclaim that holds the blob looks at its pins next. A purge that had deleted the pin and
/// then waited for the blob would close a circle with it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn purge_waits_for_a_held_blob_before_it_deletes_the_pin() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let (asset, blob) = seed_purgeable_doc(pool, org, owner).await;
    let purge_pool = support::server_pool(&db, "purge-lock-blob", 2).await;
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM blobs WHERE id = $1 FOR UPDATE")
        .bind(blob)
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let task = tokio::spawn({
        let purge_pool = purge_pool.clone();
        async move { run_purge_hook(&purge_pool, org, asset, AssetKind::Doc).await }
    });
    support::wait_for_app_lock_wait(pool, "purge-lock-blob").await;
    sqlx::query("SELECT 1 FROM crdt_snapshot_blob_pins WHERE blob_id = $1 FOR UPDATE NOWAIT")
        .bind(blob)
        .fetch_one(&mut *holder)
        .await
        .expect("the waiting purge has not touched the pin");
    holder.rollback().await.unwrap();

    let purged = tokio::time::timeout(Duration::from_secs(5), task).await;
    purged.unwrap().unwrap().expect("the purge succeeds");
    assert_eq!(support::rows(pool, "crdt_snapshot_blob_pins", org).await, 0);
    purge_pool.close().await;
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_purge_never_deadlock() {
    let db = TestDb::new().await;
    let pool = &db.pool;

    // Order A: organization delete holds the org lock before purge starts.
    {
        let org = support::org(pool).await;
        let owner = support::member(pool, org).await;
        let (asset, _) = seed_purgeable_doc(pool, org, owner).await;
        let purge_pool = support::server_pool(&db, "purge-after-del", 2).await;

        let mut del_tx = pool.begin().await.unwrap();
        let deleted = sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(org)
            .execute(&mut *del_tx)
            .await
            .unwrap();
        assert_eq!(deleted.rows_affected(), 1);

        let purge_task = tokio::spawn({
            let purge_pool = purge_pool.clone();
            async move { run_purge_hook(&purge_pool, org, asset, AssetKind::Doc).await }
        });
        support::wait_for_app_lock_wait(pool, "purge-after-del").await;
        del_tx.commit().await.unwrap();

        tokio::time::timeout(Duration::from_secs(5), purge_task)
            .await
            .unwrap()
            .unwrap()
            .expect("purge after org delete returns Ok with no 40P01");
        assert_no_crdt_rows(pool, org).await;
        purge_pool.close().await;
    }

    // Order B: purge holds the org and head locks before organization delete starts.
    {
        let org = support::org(pool).await;
        let owner = support::member(pool, org).await;
        let (asset, _) = seed_purgeable_doc(pool, org, owner).await;
        let del_pool = support::server_pool(&db, "del-after-purge", 2).await;

        let mut purge_tx = pool.begin().await.unwrap();
        CrdtPurgeHook
            .lock_before_storage(&mut *purge_tx, org, asset, AssetKind::Doc)
            .await
            .unwrap();
        CrdtPurgeHook
            .purge_asset(&mut *purge_tx, org, asset, AssetKind::Doc)
            .await
            .unwrap();

        let del_task = tokio::spawn({
            let del_pool = del_pool.clone();
            async move {
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(org)
                    .execute(&del_pool)
                    .await
                    .map(|r| r.rows_affected())
            }
        });
        support::wait_for_app_lock_wait(pool, "del-after-purge").await;
        purge_tx.commit().await.unwrap();

        let rows = tokio::time::timeout(Duration::from_secs(5), del_task)
            .await
            .unwrap()
            .unwrap()
            .expect("org delete after purge finishes with no 40P01");
        assert_eq!(rows, 1);
        assert_no_crdt_rows(pool, org).await;
        del_pool.close().await;
    }
    db.finish().await;
}

async fn assert_no_crdt_rows(pool: &PgPool, org: Uuid) {
    for table in [
        "crdt_heads",
        "crdt_updates",
        "crdt_snapshots",
        "crdt_snapshot_payloads",
        "crdt_snapshot_blob_pins",
    ] {
        assert_eq!(support::rows(pool, table, org).await, 0, "{table}");
    }
}
