//! Hook tests wired through `WorkspaceHooks` and `achilles_workspace` purge/storage entry points.
//!
//! Uses `achilles_workspace::assets::purge::purge_committed` and `storage::used_bytes` because
//! `achilles-crdt` does not depend on `achilles-perm` or `achilles-auth` to construct
//! `WorkspaceService` or `WorkspaceCaller`.

use std::sync::Arc;

use achilles_core::workspace_hooks::{HookActor, NoopLegalHoldGuard, StorageQuotaContributor};
use achilles_crdt::{CrdtDuplicateHook, CrdtPurgeHook, CrdtQuotaContributor};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::assets::purge::{PurgeOutcome, PurgeReason, purge_committed};
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::storage::{
    Contributors, OrgStorage, PgUploadReservationReleaser, QuotaAssetCreateGuard, apply_ref_delta,
    lock_org_storage, used_bytes,
};
use sqlx::PgConnection;
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{self, HeadSeed, Snap, TestDb};

/// Matches `achilles-server/src/storage_boot.rs` with no closed kinds (without
/// `WorkQuotaContributor`, since `achilles-tasks` is not a dependency of `achilles-crdt`).
fn boot_hooks(quota_limit: u64) -> (Contributors, WorkspaceHooks) {
    let contributors: Contributors = Arc::from(vec![
        Arc::new(CrdtQuotaContributor) as Arc<dyn StorageQuotaContributor<PgConnection>>
    ]);
    let hooks = WorkspaceHooks::builder()
        .with_quota_contributor(Arc::clone(&contributors[0]))
        .with_asset_create_guard(Arc::new(QuotaAssetCreateGuard::new(
            quota_limit,
            contributors.clone(),
        )))
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_storage_quota_bytes(quota_limit)
        .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .with_purge_hook(Arc::new(CrdtPurgeHook))
        .with_legal_hold_guard(Arc::new(NoopLegalHoldGuard))
        .build()
        .unwrap();
    (contributors, hooks)
}

async fn org_used_bytes(pool: &PgPool, org: Uuid, contributors: &Contributors) -> u64 {
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org)
    .fetch_optional(&mut *tx)
    .await
    .unwrap();
    let storage = match row {
        Some((active_blob_bytes, trashed_blob_bytes, reserved_bytes)) => OrgStorage {
            active_blob_bytes,
            trashed_blob_bytes,
            reserved_bytes,
        },
        None => OrgStorage {
            active_blob_bytes: 0,
            trashed_blob_bytes: 0,
            reserved_bytes: 0,
        },
    };
    let total = used_bytes(&mut tx, org, &storage, contributors)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    total
}

async fn insert_file_version(
    pool: &PgPool,
    org: Uuid,
    file_asset: Uuid,
    blob_id: Uuid,
    blob_size: i64,
    owner: Uuid,
) {
    let version_id = Uuid::now_v7();
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    lock_org_storage(&mut tx, org).await.unwrap();
    sqlx::query(
        "INSERT INTO workspace_file_versions (id, org_id, asset_id, version_number, blob_id, created_by) \
         VALUES ($1, $2, $3, 1, $4, $5)",
    )
    .bind(version_id)
    .bind(org)
    .bind(file_asset)
    .bind(blob_id)
    .bind(owner)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = $3 WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(file_asset)
    .bind(version_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    apply_ref_delta(&mut tx, org, blob_id, blob_size, 1, 0)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn trash_file_with_ledger(
    pool: &PgPool,
    org: Uuid,
    file_asset: Uuid,
    blob_id: Uuid,
    size: i64,
) {
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    lock_org_storage(&mut tx, org).await.unwrap();
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(file_asset)
    .execute(&mut *tx)
    .await
    .unwrap();
    apply_ref_delta(&mut tx, org, blob_id, size, -1, 1)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn purge_of_doc_sheet_and_slide_reduces_org_used_bytes_by_exact_amount() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (contributors, hooks) = boot_hooks(u64::MAX);
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;

    for (kind, snap_size, blob_size) in [
        ("doc", 1_200_i64, 500_i64),
        ("sheet", 2_400_i64, 800_i64),
        ("slide", 3_600_i64, 1_100_i64),
    ] {
        let asset = support::asset(pool, org, owner, kind).await;
        let body = vec![0x42_u8; usize::try_from(snap_size).unwrap()];
        let snap = Snap::new(org, asset, "checkpoint", snap_size).with_bytes(&body);
        let snap_id = support::insert_snapshot(pool, &snap).await;
        support::insert_payload(pool, org, asset, snap_id, &body).await;
        let blob = support::blob(pool, org, blob_size).await;
        support::insert_pin(pool, org, asset, snap_id, blob).await;
        support::insert_head(
            pool,
            org,
            asset,
            HeadSeed {
                current: Some(snap_id),
                ..HeadSeed::empty()
            },
        )
        .await;

        let before = org_used_bytes(pool, org, &contributors).await;
        let asset_bytes = u64::try_from(snap_size + blob_size).unwrap();
        assert_eq!(before, asset_bytes, "{kind}: before purge");

        support::trash_asset_sql(pool, org, asset).await;
        let outcome = purge_committed(
            pool,
            &hooks,
            org,
            asset,
            &HookActor::system(),
            PurgeReason::Manual,
        )
        .await
        .unwrap();
        assert!(
            matches!(outcome, PurgeOutcome::Purged { .. }),
            "{kind}: {outcome:?}"
        );

        let after = org_used_bytes(pool, org, &contributors).await;
        assert_eq!(before - after, asset_bytes, "{kind}: used bytes drop");
        assert_eq!(after, 0, "{kind}: org back to 0");
    }
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_keeps_blob_shared_with_file_until_last_holder_is_gone() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (contributors, hooks) = boot_hooks(u64::MAX);
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;

    let shared_size = 750_i64;
    let shared_blob = support::blob(pool, org, shared_size).await;

    // A doc pinning `shared_blob`.
    let doc = support::asset(pool, org, owner, "doc").await;
    let body = b"doc-sharing-blob".to_vec();
    let snap_size = i64::try_from(body.len()).unwrap();
    let snap_id = support::insert_pg_snapshot_with_body(pool, org, doc, "checkpoint", &body).await;
    support::insert_pin(pool, org, doc, snap_id, shared_blob).await;
    support::insert_head(
        pool,
        org,
        doc,
        HeadSeed {
            current: Some(snap_id),
            ..HeadSeed::empty()
        },
    )
    .await;

    // An uploaded file referencing the same `shared_blob`.
    let file = support::asset(pool, org, owner, "file").await;
    insert_file_version(pool, org, file, shared_blob, shared_size, owner).await;

    // The shared blob is counted once (via workspace_blob_refs), not twice.
    assert_eq!(
        org_used_bytes(pool, org, &contributors).await,
        u64::try_from(snap_size + shared_size).unwrap()
    );

    support::trash_asset_sql(pool, org, doc).await;
    trash_file_with_ledger(pool, org, file, shared_blob, shared_size).await;

    // Purge the doc first and run reclaim: the file still holds the shared blob.
    let outcome = purge_committed(
        pool,
        &hooks,
        org,
        doc,
        &HookActor::system(),
        PurgeReason::EmptyTrash,
    )
    .await
    .unwrap();
    assert!(matches!(outcome, PurgeOutcome::Purged { .. }));
    assert_eq!(
        org_used_bytes(pool, org, &contributors).await,
        u64::try_from(shared_size).unwrap(),
        "only the file's reference remains"
    );

    support::run_reclaim_jobs(pool, org).await;
    assert!(
        support::blob_exists(pool, org, shared_blob).await,
        "shared blob survives while the file still references it"
    );

    // Purge the file (last holder) and run reclaim: now the blob goes.
    let outcome = purge_committed(
        pool,
        &hooks,
        org,
        file,
        &HookActor::system(),
        PurgeReason::EmptyTrash,
    )
    .await
    .unwrap();
    assert!(matches!(outcome, PurgeOutcome::Purged { .. }));
    assert_eq!(org_used_bytes(pool, org, &contributors).await, 0);

    support::run_reclaim_jobs(pool, org).await;
    assert!(
        !support::blob_exists(pool, org, shared_blob).await,
        "shared blob is reclaimed once its last holder is gone"
    );
    let delete_jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.delete_object' AND payload->>'storageKey' = $2",
    )
    .bind(org)
    .bind(format!("blobs/{org}/{shared_blob}"))
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(delete_jobs, 1);
    db.finish().await;
}
