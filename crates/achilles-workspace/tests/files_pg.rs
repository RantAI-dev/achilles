#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Drive files at the PostgreSQL level, for what HTTP tests cannot show:
//! twenty concurrent attaches of one blob, attach and duplicate racing the reservation
//! prune for many rounds, two concurrent thumbnail replaces, the thumbnail compensating
//! transaction, the duplicate hook lookup order, and twenty requests at once on the server's
//! default pool. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL` (see `scripts/check.sh --part contract`).

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtDuplicateHook;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::caller::{WorkspaceCaller, WorkspaceContext};
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::files::download::{DownloadVariant, ShareLinkRef};
use achilles_workspace::hooks::AssetCreateRefusal;
use achilles_workspace::lists::{AssetListQuery, AssetSort, View};
use achilles_workspace::share_links::{
    CreateShareLink, CreatedShareLink, LinkAudience, link_access,
};
use achilles_workspace::storage::{
    Contributors, PgUploadReservationReleaser, QuotaAssetCreateGuard, prune_expired_committed,
    reconcile_org,
};
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use uuid::Uuid;

/// The default pool of the server: exactly 10 connections with a 3 s acquire timeout. Twenty
/// concurrent requests against the org row lock must make progress on this pool alone,
/// without any of them asking the permission service for a second connection while locked.
async fn server_pool(db: &TestDb) -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let options = PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db.db_name());
    PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(options)
        .await
        .unwrap()
}

/// The service with the server's hooks. `duplicate_hooks` registers both duplicate hooks, the
/// CRDT one for Docs, Sheets and Slides and the one for files, as `serve.rs` does.
fn service(pool: PgPool, quota_bytes: u64, duplicate_hooks: bool) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let mut builder = WorkspaceHooks::builder()
        .with_storage_quota_bytes(quota_bytes)
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser));
    if duplicate_hooks {
        builder = builder
            .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
            .with_duplicate_hook(Arc::new(DriveDuplicateHook));
    }
    let hooks = builder.build().unwrap();
    WorkspaceService::new(pool, perm, hooks)
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Files Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn member(pool: &PgPool, org: Uuid) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Files Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    user
}

fn caller(user: Uuid, org: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    }
}

/// A `ready` blob of `size` bytes uploaded by `by`.
async fn ready_blob(
    pool: &PgPool,
    org: Uuid,
    by: Uuid,
    size: i64,
    content_type: &str,
    detected_type: Option<&str>,
) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, $5, 'file.bin', $6, 'ready', $7, $8, \
          now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(content_type)
    .bind(by)
    .bind(format!("blobs/{org}/{id}"))
    .bind(detected_type)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Writes a reservation of `blob` expiring `expires_in_secs` from now, adding its size to
/// `reserved_bytes` as the quota guard would.
async fn reservation(pool: &PgPool, org: Uuid, blob: Uuid, size: i64, expires_in_secs: f64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + $4 * interval '1 second')",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .bind(expires_in_secs)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

async fn ledger(pool: &PgPool, org: Uuid) -> (i64, i64, i64) {
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org)
    .fetch_optional(pool)
    .await
    .unwrap();
    row.unwrap_or((0, 0, 0))
}

async fn refs(pool: &PgPool, org: Uuid, blob: Uuid) -> Option<(i64, i32, i32)> {
    sqlx::query_as(
        "SELECT size_bytes, live_ref_count, trashed_ref_count FROM workspace_blob_refs \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_optional(pool)
    .await
    .unwrap()
}

async fn reservation_size(pool: &PgPool, org: Uuid, blob: Uuid) -> Option<i64> {
    sqlx::query_scalar(
        "SELECT size_bytes FROM workspace_upload_reservations \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_optional(pool)
    .await
    .unwrap()
}

async fn reclaim_count(pool: &PgPool, org: Uuid, blob: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(org)
    .bind(blob.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn count(pool: &PgPool, sql: &str, org: Uuid) -> i64 {
    sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql.to_owned()))
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn join<T>(handle: tokio::task::JoinHandle<T>) -> T {
    match handle.await {
        Ok(value) => value,
        Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
        Err(err) => panic!("task did not finish: {err}"),
    }
}

#[tokio::test]
async fn twenty_concurrent_attaches_of_one_blob_exactly_one_wins() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000, true);
    let blob = ready_blob(&pool, org, user, 100, "text/plain", None).await;
    reservation(&pool, org, blob, 100, 3600.0).await;

    let mut handles = Vec::new();
    for _ in 0..20 {
        let svc = svc.clone();
        let who = caller(user, org);
        handles.push(tokio::spawn(async move {
            svc.attach_file(&who, blob, None, None).await
        }));
    }
    let mut wins = 0;
    let mut conflicts = 0;
    for handle in handles {
        match join(handle).await {
            Ok(_) => wins += 1,
            Err(WorkspaceError::Conflict(_)) => conflicts += 1,
            Err(other) => panic!("unexpected attach outcome: {other:?}"),
        }
    }
    assert_eq!(wins, 1, "exactly one attach succeeds");
    assert_eq!(conflicts, 19, "the other nineteen are 409 conflict");
    assert_eq!(refs(&pool, org, blob).await, Some((100, 1, 0)));
    assert_eq!(ledger(&pool, org).await, (100, 0, 0));
    assert_eq!(reservation_size(&pool, org, blob).await, None);
    let versions: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_file_versions WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(versions, 1);
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn attach_and_duplicate_against_prune_never_deadlock_or_drift() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);

    let mut previous_asset: Option<Uuid> = None;
    for round in 0..20_i64 {
        let size = 50 + round;
        let blob = ready_blob(&pool, org, user, size, "text/plain", None).await;
        reservation(&pool, org, blob, size, 3600.0).await;
        // An expired reservation the prune frees each round, beside the live one.
        let stale = ready_blob(&pool, org, user, 10, "text/plain", None).await;
        reservation(&pool, org, stale, 10, -60.0).await;

        let attach = {
            let svc = svc.clone();
            let who = caller(user, org);
            tokio::spawn(async move { svc.attach_file(&who, blob, None, None).await })
        };
        let prune_pool = pool.clone();
        let prune = tokio::spawn(async move {
            for _ in 0..10 {
                prune_expired_committed(&prune_pool, org).await.unwrap();
            }
        });
        let duplicate = previous_asset.map(|source_id| {
            let svc = svc.clone();
            let who = caller(user, org);
            tokio::spawn(async move { svc.duplicate_asset(&who, source_id, None).await })
        });

        let attached = tokio::time::timeout(Duration::from_secs(60), join(attach))
            .await
            .unwrap_or_else(|_| panic!("attach deadlocked in round {round}"))
            .unwrap_or_else(|err| panic!("attach failed in round {round}: {err:?}"));
        previous_asset = Some(attached.id);
        tokio::time::timeout(Duration::from_secs(60), join(prune))
            .await
            .unwrap_or_else(|_| panic!("prune deadlocked in round {round}"));
        if let Some(handle) = duplicate {
            tokio::time::timeout(Duration::from_secs(60), join(handle))
                .await
                .unwrap_or_else(|_| panic!("duplicate deadlocked in round {round}"))
                .unwrap_or_else(|err| panic!("duplicate failed in round {round}: {err:?}"));
        }

        let outcome = reconcile_org(&pool, org).await.unwrap();
        assert!(
            !outcome.has_drift(),
            "ledger drifted in round {round}: {outcome:?}"
        );
    }
    pool.close().await;
    db.finish().await;
}

/// An image file asset attached by `user`, with its current version id.
async fn image_asset(pool: &PgPool, svc: &WorkspaceService, org: Uuid, user: Uuid) -> (Uuid, Uuid) {
    let main = ready_blob(pool, org, user, 200, "image/jpeg", Some("image/jpeg")).await;
    reservation(pool, org, main, 200, 3600.0).await;
    let view = svc
        .attach_file(&caller(user, org), main, None, None)
        .await
        .unwrap();
    let version_id = view.current_version.unwrap().id;
    (view.id, version_id)
}

#[tokio::test]
async fn thumbnail_replaced_by_two_callers_at_once_leaves_one_current() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    assert_eq!(prep.version_id, version_id);

    let thumb_a = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb_a, 30, 3600.0).await;
    let thumb_b = ready_blob(&pool, org, user, 40, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb_b, 40, 3600.0).await;

    let first = {
        let svc = svc.clone();
        let who = caller(user, org);
        tokio::spawn(async move {
            svc.commit_thumbnail(&who, asset_id, version_id, thumb_a)
                .await
        })
    };
    let second = {
        let svc = svc.clone();
        let who = caller(user, org);
        tokio::spawn(async move {
            svc.commit_thumbnail(&who, asset_id, version_id, thumb_b)
                .await
        })
    };
    join(first).await.expect("first thumbnail commit");
    join(second).await.expect("second thumbnail commit");

    let current: Option<Uuid> = sqlx::query_scalar(
        "SELECT thumbnail_blob_id FROM workspace_file_versions \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let current = current.expect("one current thumbnail");
    let (loser, loser_size) = if current == thumb_a {
        (thumb_b, 40)
    } else {
        assert_eq!(current, thumb_b);
        (thumb_a, 30)
    };
    let winner_size = if current == thumb_a { 30 } else { 40 };
    assert_eq!(
        refs(&pool, org, current).await,
        Some((winner_size, 1, 0)),
        "the current thumbnail keeps its refs row"
    );
    assert_eq!(
        refs(&pool, org, loser).await,
        None,
        "the loser's refs row is gone"
    );
    assert_eq!(reclaim_count(&pool, org, loser).await, 1);
    assert_eq!(reclaim_count(&pool, org, current).await, 0);
    assert_eq!(reservation_size(&pool, org, thumb_a).await, None);
    assert_eq!(reservation_size(&pool, org, thumb_b).await, None);
    assert_eq!(ledger(&pool, org).await, (200 + winner_size, 0, 0));
    let _ = loser_size;
    let outcome = reconcile_org(&pool, org).await.unwrap();
    assert!(
        !outcome.has_drift(),
        "drift after thumbnail race: {outcome:?}"
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn thumbnail_commit_compensates_when_the_asset_changes() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();

    // The uploaded thumbnail: a ready blob holding a reservation, as the route leaves it.
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb, 30, 3600.0).await;
    assert_eq!(ledger(&pool, org).await, (200, 0, 30));

    // The asset changes between the upload and the commit: it goes to Trash.
    sqlx::query("UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(asset_id)
        .execute(&pool)
        .await
        .unwrap();

    let result = svc
        .commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await;
    match &result {
        Err(WorkspaceError::AssetTrashed) => {}
        other => panic!("expected asset_trashed, got {other:?}"),
    }
    // The compensating transaction ran inside commit_thumbnail.
    assert_eq!(reservation_size(&pool, org, thumb).await, None);
    assert_eq!(ledger(&pool, org).await.2, 0, "reserved_bytes is released");
    assert_eq!(reclaim_count(&pool, org, thumb).await, 1);
    assert_eq!(refs(&pool, org, thumb).await, None);
    let thumbnail_on_version: Option<Uuid> = sqlx::query_scalar(
        "SELECT thumbnail_blob_id FROM workspace_file_versions \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(thumbnail_on_version, None);
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn missing_duplicate_hook_rolls_back_and_quota_refusal_wins() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let who = caller(user, org);

    // No duplicate hook for Docs and no quota guard: the copy is created, the missing hook
    // answers conflict, and the rollback leaves no asset, tuple or audit row behind.
    let plain = {
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
        WorkspaceService::new(pool.clone(), perm, WorkspaceHooks::default())
    };
    let doc = plain
        .create_asset(
            &who,
            CreateAssetInput {
                kind: achilles_core::asset_kind::AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    let assets_before = count(
        &pool,
        "SELECT count(*) FROM workspace_assets WHERE org_id = $1",
        org,
    )
    .await;
    let tuples_before = count(
        &pool,
        "SELECT count(*) FROM permission_tuples WHERE org_id = $1",
        org,
    )
    .await;
    let audits_before = count(
        &pool,
        "SELECT count(*) FROM audit_logs WHERE org_id = $1",
        org,
    )
    .await;
    let duplicated = plain.duplicate_asset(&who, doc.id, None).await;
    assert!(
        matches!(duplicated, Err(WorkspaceError::Conflict(_))),
        "missing hook answers conflict: {duplicated:?}"
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM workspace_assets WHERE org_id = $1",
            org
        )
        .await,
        assets_before
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM permission_tuples WHERE org_id = $1",
            org
        )
        .await,
        tuples_before
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM audit_logs WHERE org_id = $1",
            org
        )
        .await,
        audits_before
    );

    // In a full org the same missing-hook duplicate answers the storage limit instead,
    // because create_asset (and its quota guard) runs before the hook lookup.
    let contributors: Contributors = Arc::from(Vec::new());
    let guarded = {
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
        let hooks = WorkspaceHooks::builder()
            .with_asset_create_guard(Arc::new(QuotaAssetCreateGuard::new(1_000, contributors)))
            .with_storage_quota_bytes(1_000)
            .build()
            .unwrap();
        WorkspaceService::new(pool.clone(), perm, hooks)
    };
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, active_blob_bytes) VALUES ($1, 1000) \
         ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes",
    )
    .bind(org)
    .execute(&pool)
    .await
    .unwrap();
    let refused = guarded.duplicate_asset(&who, doc.id, None).await;
    assert!(
        matches!(
            refused,
            Err(WorkspaceError::CreateRefused(
                AssetCreateRefusal::StorageLimitReached
            ))
        ),
        "a full org answers the storage limit: {refused:?}"
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM workspace_assets WHERE org_id = $1",
            org
        )
        .await,
        assets_before
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn twenty_concurrent_attaches_of_twenty_blobs_all_succeed_pool10() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);

    let mut blobs = Vec::new();
    let mut total = 0_i64;
    for i in 0..20_i64 {
        let size = 100 + i;
        total += size;
        let blob = ready_blob(&pool, org, user, size, "text/plain", None).await;
        reservation(&pool, org, blob, size, 3600.0).await;
        blobs.push((blob, size));
    }

    let mut handles = Vec::new();
    for (blob, _) in &blobs {
        let blob = *blob;
        let svc = svc.clone();
        let who = caller(user, org);
        handles.push(tokio::spawn(async move {
            svc.attach_file(&who, blob, None, None).await
        }));
    }
    for handle in handles {
        join(handle).await.expect("concurrent attach");
    }
    for (blob, size) in &blobs {
        assert_eq!(refs(&pool, org, *blob).await, Some((*size, 1, 0)));
    }
    assert_eq!(ledger(&pool, org).await, (total, 0, 0));
    let outcome = reconcile_org(&pool, org).await.unwrap();
    assert!(
        !outcome.has_drift(),
        "drift after concurrent attaches: {outcome:?}"
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn twenty_concurrent_thumbnail_commits_all_succeed_pool10() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);

    let mut commits = Vec::new();
    for _ in 0..20 {
        let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
        let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
        assert_eq!(prep.version_id, version_id);
        let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
        reservation(&pool, org, thumb, 30, 3600.0).await;
        commits.push((asset_id, version_id, thumb));
    }

    let mut handles = Vec::new();
    for (asset_id, version_id, thumb) in &commits {
        let (asset_id, version_id, thumb) = (*asset_id, *version_id, *thumb);
        let svc = svc.clone();
        let who = caller(user, org);
        handles.push(tokio::spawn(async move {
            svc.commit_thumbnail(&who, asset_id, version_id, thumb)
                .await
        }));
    }
    for handle in handles {
        join(handle).await.expect("concurrent thumbnail commit");
    }
    for (_, version_id, thumb) in &commits {
        let current: Option<Uuid> = sqlx::query_scalar(
            "SELECT thumbnail_blob_id FROM workspace_file_versions \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(org)
        .bind(*version_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(current, Some(*thumb));
        assert_eq!(refs(&pool, org, *thumb).await, Some((30, 1, 0)));
    }
    let outcome = reconcile_org(&pool, org).await.unwrap();
    assert!(
        !outcome.has_drift(),
        "drift after concurrent thumbnails: {outcome:?}"
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn twenty_concurrent_duplicates_of_one_file_pool10() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb, 30, 3600.0).await;
    svc.commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await
        .unwrap();
    let main_blob: Uuid = sqlx::query_scalar(
        "SELECT blob_id FROM workspace_file_versions WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let active_before = ledger(&pool, org).await;

    let mut handles = Vec::new();
    for _ in 0..20 {
        let svc = svc.clone();
        let who = caller(user, org);
        handles.push(tokio::spawn(async move {
            svc.duplicate_asset(&who, asset_id, None).await
        }));
    }
    for handle in handles {
        join(handle).await.expect("concurrent duplicate");
    }
    assert_eq!(refs(&pool, org, main_blob).await, Some((200, 21, 0)));
    assert_eq!(refs(&pool, org, thumb).await, Some((30, 21, 0)));
    assert_eq!(ledger(&pool, org).await, active_before);
    let outcome = reconcile_org(&pool, org).await.unwrap();
    assert!(!outcome.has_drift(), "drift after duplicates: {outcome:?}");
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn duplicate_of_a_pinned_version_is_not_pinned() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    sqlx::query(
        "UPDATE workspace_file_versions SET is_pinned = true WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .execute(&pool)
    .await
    .unwrap();

    let copy = svc.duplicate_asset(&who, asset_id, None).await.unwrap();
    let copy_pinned: bool = sqlx::query_scalar(
        "SELECT is_pinned FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2",
    )
    .bind(org)
    .bind(copy.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!copy_pinned, "the copy version starts unpinned");
    let source_pinned: bool = sqlx::query_scalar(
        "SELECT is_pinned FROM workspace_file_versions WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(source_pinned, "the source version keeps its pin");
    pool.close().await;
    db.finish().await;
}

/// An org owner with the org tuples `org_role_tuples` gives them, as the invite path writes.
async fn owner(pool: &PgPool, org: Uuid) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Files Owner', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'owner')")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
    let tuples = achilles_auth::org_tuples::org_role_tuples(org, user, OrgRole::Owner).unwrap();
    let ctx = achilles_audit::AuditContext {
        actor: achilles_audit::Actor::system(),
        request_id: None,
    };
    let mut tx = pool.begin().await.unwrap();
    achilles_perm::PgTupleWriter::write(
        &mut tx,
        achilles_perm::OrgId::new(org).unwrap(),
        &ctx,
        &tuples,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    user
}

fn owner_caller(user: Uuid, org: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role: OrgRole::Owner,
        request_id: None,
    }
}

async fn shared_space(svc: &WorkspaceService, who: &WorkspaceCaller) -> Uuid {
    svc.create_space(
        who,
        achilles_workspace::spaces::CreateSpace {
            name: "Shared".to_owned(),
            description: None,
            visibility: achilles_workspace::spaces::SpaceVisibility::Company,
            default_access: Some(achilles_workspace::spaces::DefaultAccess::Edit),
            team_id: None,
            icon: None,
            manager_ids: Vec::new(),
            member_ids: Vec::new(),
        },
    )
    .await
    .unwrap()
    .id
}

#[tokio::test]
async fn twenty_concurrent_attaches_into_one_space_pool10() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = owner(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = owner_caller(user, org);
    let space_id = shared_space(&svc, &who).await;

    let mut blobs = Vec::new();
    for i in 0..20_i64 {
        let blob = ready_blob(&pool, org, user, 100 + i, "text/plain", None).await;
        reservation(&pool, org, blob, 100 + i, 3600.0).await;
        blobs.push(blob);
    }
    let mut handles = Vec::new();
    for blob in blobs {
        let svc = svc.clone();
        let who = who.clone();
        handles.push(tokio::spawn(async move {
            svc.attach_file(&who, blob, None, Some(space_id)).await
        }));
    }
    for handle in handles {
        join(handle).await.expect("concurrent space attach");
    }
    let in_space: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_assets WHERE org_id = $1 AND space_id = $2 AND kind = 'file'",
    )
    .bind(org)
    .bind(space_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(in_space, 20);
    let outcome = reconcile_org(&pool, org).await.unwrap();
    assert!(
        !outcome.has_drift(),
        "drift after space attaches: {outcome:?}"
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn twenty_concurrent_new_docs_in_one_space_pool10() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = owner(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = owner_caller(user, org);
    let space_id = shared_space(&svc, &who).await;

    let mut handles = Vec::new();
    for i in 0..20 {
        let svc = svc.clone();
        let who = who.clone();
        handles.push(tokio::spawn(async move {
            svc.create_asset(
                &who,
                CreateAssetInput {
                    kind: achilles_core::asset_kind::AssetKind::Doc,
                    title: format!("Doc {i}"),
                    space_id: Some(space_id),
                },
            )
            .await
        }));
    }
    for handle in handles {
        join(handle).await.expect("concurrent doc create");
    }
    let in_space: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_assets WHERE org_id = $1 AND space_id = $2 AND kind = 'doc'",
    )
    .bind(org)
    .bind(space_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(in_space, 20);
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn twenty_concurrent_duplicates_of_one_space_file_pool10() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = owner(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = owner_caller(user, org);
    let space_id = shared_space(&svc, &who).await;
    let blob = ready_blob(&pool, org, user, 100, "text/plain", None).await;
    reservation(&pool, org, blob, 100, 3600.0).await;
    let source = svc
        .attach_file(&who, blob, None, Some(space_id))
        .await
        .unwrap();

    let mut handles = Vec::new();
    for _ in 0..20 {
        let svc = svc.clone();
        let who = who.clone();
        handles.push(tokio::spawn(async move {
            svc.duplicate_asset(&who, source.id, None).await
        }));
    }
    for handle in handles {
        join(handle).await.expect("concurrent space duplicate");
    }
    assert_eq!(refs(&pool, org, blob).await, Some((100, 21, 0)));
    let outcome = reconcile_org(&pool, org).await.unwrap();
    assert!(
        !outcome.has_drift(),
        "drift after space duplicates: {outcome:?}"
    );
    pool.close().await;
    db.finish().await;
}

/// Twenty copies of one Doc with content at once: the CRDT hook, like the file hook, must need
/// no second connection.
#[tokio::test]
async fn twenty_concurrent_duplicates_of_one_space_doc_pool10() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = owner(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = owner_caller(user, org);
    let space_id = shared_space(&svc, &who).await;
    let source = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: Some(space_id),
            },
        )
        .await
        .unwrap();
    let update = b"one update".to_vec();
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \
         current_snapshot_id, pending_count, pending_bytes, pending_since, dirty_since, \
         last_update_at, last_checkpoint_at, pins_incomplete, compaction_failures, \
         next_compaction_at, last_compacted_at) \
         VALUES ($1, $2, $3, 1, 1, 0, NULL, 1, $4, now(), now(), now(), NULL, false, 0, NULL, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(source.id)
    .bind(update.len() as i64)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
         VALUES ($1, $2, $3, 1, 1, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(source.id)
    .bind(&update)
    .execute(&pool)
    .await
    .unwrap();

    let mut handles = Vec::new();
    for _ in 0..20 {
        let svc = svc.clone();
        let who = who.clone();
        handles.push(tokio::spawn(async move {
            svc.duplicate_asset(&who, source.id, None).await
        }));
    }
    for handle in handles {
        join(handle).await.expect("concurrent doc duplicate");
    }
    let copied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM crdt_updates WHERE org_id = $1 AND asset_id <> $2 AND payload = $3",
    )
    .bind(org)
    .bind(source.id)
    .bind(&update)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(copied, 20, "every copy holds the source's content");
    pool.close().await;
    db.finish().await;
}

/// Holds the organization row `FOR UPDATE` in a transaction until `go` arrives, then deletes
/// the organization. Returns the task and a sender for `go`.
fn organization_delete(
    pool: PgPool,
    org: Uuid,
) -> (
    tokio::task::JoinHandle<Result<(), sqlx::Error>>,
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
) {
    let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
    let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT id FROM organizations WHERE id = $1 FOR UPDATE")
            .bind(org)
            .execute(&mut *tx)
            .await?;
        let _ = started_tx.send(());
        let _ = go_rx.await;
        sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(org)
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    });
    (handle, go_tx, started_rx)
}

#[tokio::test]
async fn thumbnail_commit_races_organization_delete_without_deadlock() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb, 30, 3600.0).await;

    let (delete, go, started) = organization_delete(pool.clone(), org);
    let _ = started.await;
    let commit = {
        let svc = svc.clone();
        let who = caller(user, org);
        tokio::spawn(async move {
            svc.commit_thumbnail(&who, asset_id, prep.version_id, thumb)
                .await
        })
    };
    // Let the commit reach its first lock (the organization row, with the fix in place).
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = go.send(());
    let deleted = tokio::time::timeout(Duration::from_secs(15), join(delete))
        .await
        .expect("organization delete finished");
    assert!(
        deleted.is_ok(),
        "the delete itself must not deadlock: {deleted:?}"
    );
    let committed = tokio::time::timeout(Duration::from_secs(15), join(commit))
        .await
        .expect("thumbnail commit finished");
    assert!(
        matches!(committed, Err(WorkspaceError::NotFound)),
        "the asset is gone with its organization, no deadlock: {committed:?}"
    );
    let _ = version_id;
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn duplicate_races_organization_delete_without_deadlock() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let (asset_id, _) = image_asset(&pool, &svc, org, user).await;

    let (delete, go, started) = organization_delete(pool.clone(), org);
    let _ = started.await;
    let duplicate = {
        let svc = svc.clone();
        let who = caller(user, org);
        tokio::spawn(async move { svc.duplicate_asset(&who, asset_id, None).await })
    };
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = go.send(());
    let deleted = tokio::time::timeout(Duration::from_secs(15), join(delete))
        .await
        .expect("organization delete finished");
    assert!(
        deleted.is_ok(),
        "the delete itself must not deadlock: {deleted:?}"
    );
    let duplicated = tokio::time::timeout(Duration::from_secs(15), join(duplicate))
        .await
        .expect("duplicate finished");
    assert!(
        matches!(duplicated, Err(WorkspaceError::NotFound)),
        "the asset is gone with its organization, no deadlock: {duplicated:?}"
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn guest_cannot_attach_in_my_drive_but_can_where_editor() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner_id = owner(&pool, org).await;
    let guest_id = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let guest = WorkspaceCaller {
        user_id: guest_id,
        org_id: org,
        role: OrgRole::Guest,
        request_id: None,
    };

    // A plain ready blob of the guest's own, as POST /v1/blobs leaves it.
    let blob = ready_blob(&pool, org, guest_id, 100, "text/plain", None).await;
    let refused = svc.attach_file(&guest, blob, None, None).await;
    assert!(
        matches!(refused, Err(WorkspaceError::PermissionDenied)),
        "a guest attach in My Drive is refused: {refused:?}"
    );
    assert_eq!(refs(&pool, org, blob).await, None);
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM workspace_assets WHERE org_id = $1 AND kind = 'file'",
            org
        )
        .await,
        0
    );

    // Where the guest holds editor on a Space (direct tuples on the Space), the same
    // attach succeeds: only My Drive is closed to guests.
    let space_id = shared_space(&svc, &owner_caller(owner_id, org)).await;
    let guest_tuples = [
        achilles_perm::Tuple {
            object: achilles_perm::ObjectRef::new(
                achilles_perm::ObjectType::new("space").unwrap(),
                space_id,
            )
            .unwrap(),
            relation: achilles_perm::Relation::new("viewer").unwrap(),
            subject: achilles_perm::TupleSubject::Subject(
                achilles_perm::Subject::new(achilles_perm::SubjectType::Guest, guest_id).unwrap(),
            ),
        },
        achilles_perm::Tuple {
            object: achilles_perm::ObjectRef::new(
                achilles_perm::ObjectType::new("space").unwrap(),
                space_id,
            )
            .unwrap(),
            relation: achilles_perm::Relation::new("editor").unwrap(),
            subject: achilles_perm::TupleSubject::Subject(
                achilles_perm::Subject::new(achilles_perm::SubjectType::Guest, guest_id).unwrap(),
            ),
        },
    ];
    let ctx = achilles_audit::AuditContext {
        actor: achilles_audit::Actor::system(),
        request_id: None,
    };
    let mut tx = pool.begin().await.unwrap();
    achilles_perm::PgTupleWriter::write(
        &mut tx,
        achilles_perm::OrgId::new(org).unwrap(),
        &ctx,
        &guest_tuples,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let attached = svc
        .attach_file(&guest, blob, None, Some(space_id))
        .await
        .expect("a guest editor attaches into the Space");
    assert_eq!(attached.space.map(|space| space.id), Some(space_id));
    assert_eq!(refs(&pool, org, blob).await, Some((100, 1, 0)));
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn attaching_a_pinned_blob_is_a_conflict() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);

    // A Doc whose snapshot pins the blob, as a CRDT compaction leaves it.
    let doc = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: achilles_core::asset_kind::AssetKind::Doc,
                title: "Pinned doc".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    let blob = ready_blob(&pool, org, user, 100, "image/png", Some("image/png")).await;
    reservation(&pool, org, blob, 100, 3600.0).await;
    let snapshot = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_snapshots (id, org_id, asset_id, generation, compacted_seq, kind, name, \
         size_bytes, sha256, compression, storage_backend, storage_key) \
         VALUES ($1, $2, $3, 1, 0, 'working', NULL, 10, $4, 'zstd', 'pg', NULL)",
    )
    .bind(snapshot)
    .bind(org)
    .bind(doc.id)
    .bind(vec![0_u8; 32])
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(doc.id)
    .bind(snapshot)
    .bind(blob)
    .execute(&pool)
    .await
    .unwrap();

    let refused = svc.attach_file(&who, blob, None, None).await;
    assert!(
        matches!(refused, Err(WorkspaceError::Conflict(_))),
        "a pinned blob cannot also attach: {refused:?}"
    );
    assert_eq!(refs(&pool, org, blob).await, None);
    assert_eq!(
        reservation_size(&pool, org, blob).await,
        Some(100),
        "the rolled-back attach leaves the reservation in place"
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn thumbnail_commit_after_version_change_compensates() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb, 30, 3600.0).await;

    // The current version moves on between the upload and the commit.
    let newer_blob = ready_blob(&pool, org, user, 210, "image/jpeg", Some("image/jpeg")).await;
    let newer_version = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, is_pinned, created_by) \
         VALUES ($1, $2, $3, 2, $4, false, $5)",
    )
    .bind(newer_version)
    .bind(org)
    .bind(asset_id)
    .bind(newer_blob)
    .bind(user)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = $3 WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(asset_id)
    .bind(newer_version)
    .execute(&pool)
    .await
    .unwrap();

    let refused = svc
        .commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await;
    assert!(
        matches!(refused, Err(WorkspaceError::Conflict(_))),
        "a moved-on version refuses: {refused:?}"
    );
    assert_eq!(reservation_size(&pool, org, thumb).await, None);
    assert_eq!(reclaim_count(&pool, org, thumb).await, 1);
    assert_eq!(refs(&pool, org, thumb).await, None);
    let thumbnail_on_old: Option<Uuid> = sqlx::query_scalar(
        "SELECT thumbnail_blob_id FROM workspace_file_versions WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(thumbnail_on_old, None);
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn thumbnail_commit_after_losing_editor_compensates() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, _) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb, 30, 3600.0).await;

    // The caller keeps viewer on the asset but loses editor after the upload.
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 \
           AND subject_type = 'user' AND subject_id = $3",
    )
    .bind(org)
    .bind(asset_id)
    .bind(user)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, subject_type, subject_id, relation, object_type, object_id) \
         VALUES ($1, $2, 'user', $3, 'viewer', 'asset', $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user)
    .bind(asset_id)
    .execute(&pool)
    .await
    .unwrap();

    let refused = svc
        .commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await;
    assert!(
        matches!(refused, Err(WorkspaceError::PermissionDenied)),
        "a viewer-only caller is refused: {refused:?}"
    );
    assert_eq!(reservation_size(&pool, org, thumb).await, None);
    assert_eq!(reclaim_count(&pool, org, thumb).await, 1);
    assert_eq!(refs(&pool, org, thumb).await, None);
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn thumbnail_commit_refuses_when_editor_is_revoked_while_it_waits() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb, 30, 3600.0).await;

    // Another transaction holds the asset row FOR UPDATE, then revokes the caller's editor
    // tuple (leaving viewer) and commits only once the thumbnail commit is waiting on it.
    let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
    let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
    let locker_pool = pool.clone();
    let locker = tokio::spawn(async move {
        let mut tx = locker_pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR UPDATE")
            .bind(org)
            .bind(asset_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        let _ = started_tx.send(());
        let _ = go_rx.await;
        sqlx::query(
            "DELETE FROM permission_tuples \
             WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 \
               AND subject_type = 'user' AND subject_id = $3",
        )
        .bind(org)
        .bind(asset_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, subject_type, subject_id, relation, object_type, object_id) \
             VALUES ($1, $2, 'user', $3, 'viewer', 'asset', $4)",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .bind(asset_id)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    });
    let _ = started_rx.await;

    let commit = {
        let svc = svc.clone();
        let who = caller(user, org);
        tokio::spawn(async move {
            svc.commit_thumbnail(&who, asset_id, prep.version_id, thumb)
                .await
        })
    };
    // Let the commit reach the asset-row lock and wait there.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = go_tx.send(());
    join(locker).await;
    let refused = tokio::time::timeout(Duration::from_secs(15), join(commit))
        .await
        .expect("thumbnail commit finished");
    assert!(
        matches!(refused, Err(WorkspaceError::PermissionDenied)),
        "the revoked editor is refused after the wait: {refused:?}"
    );
    let thumbnail_on_version: Option<Uuid> = sqlx::query_scalar(
        "SELECT thumbnail_blob_id FROM workspace_file_versions WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(thumbnail_on_version, None, "no preview was set");
    assert_eq!(reservation_size(&pool, org, thumb).await, None);
    assert_eq!(reclaim_count(&pool, org, thumb).await, 1);
    assert_eq!(refs(&pool, org, thumb).await, None);
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn thumbnail_commit_without_reservation_in_a_full_org_compensates() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    // No reservation for this thumbnail, and an org one byte short of fitting it:
    // active is the 200-byte main blob, the thumbnail needs 30 more.
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    let tight = service(pool.clone(), 229, true);

    let refused = tight
        .commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await;
    assert!(
        matches!(
            refused,
            Err(WorkspaceError::CreateRefused(
                AssetCreateRefusal::StorageLimitReached
            ))
        ),
        "a full org refuses the thumbnail: {refused:?}"
    );
    assert_eq!(reclaim_count(&pool, org, thumb).await, 1);
    assert_eq!(refs(&pool, org, thumb).await, None);
    let thumbnail_on_version: Option<Uuid> = sqlx::query_scalar(
        "SELECT thumbnail_blob_id FROM workspace_file_versions WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(thumbnail_on_version, None);
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn recommitting_the_same_thumbnail_applies_no_delta() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = caller(user, org);
    let (asset_id, version_id) = image_asset(&pool, &svc, org, user).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    let thumb = ready_blob(&pool, org, user, 30, "image/webp", Some("image/webp")).await;
    reservation(&pool, org, thumb, 30, 3600.0).await;
    svc.commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await
        .unwrap();
    let settled = ledger(&pool, org).await;
    assert_eq!(refs(&pool, org, thumb).await, Some((30, 1, 0)));

    // The same blob again, with a fresh reservation as a retried upload would hold.
    reservation(&pool, org, thumb, 30, 3600.0).await;
    let prep = svc.prepare_thumbnail(&who, asset_id).await.unwrap();
    svc.commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await
        .unwrap();

    assert_eq!(refs(&pool, org, thumb).await, Some((30, 1, 0)));
    assert_eq!(ledger(&pool, org).await, settled);
    assert_eq!(reclaim_count(&pool, org, thumb).await, 0);

    // And once more without a reservation, in an organization with no room at all.
    let full = service(pool.clone(), 230, true);
    full.commit_thumbnail(&who, asset_id, prep.version_id, thumb)
        .await
        .unwrap();
    assert_eq!(ledger(&pool, org).await, settled);
    let current: Option<Uuid> = sqlx::query_scalar(
        "SELECT thumbnail_blob_id FROM workspace_file_versions WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(version_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(current, Some(thumb));
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn space_attach_races_organization_delete_without_deadlock() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = owner(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let who = owner_caller(user, org);
    let space_id = shared_space(&svc, &who).await;
    let blob = ready_blob(&pool, org, user, 100, "text/plain", None).await;
    reservation(&pool, org, blob, 100, 3600.0).await;

    let (delete, go, started) = organization_delete(pool.clone(), org);
    let _ = started.await;
    let attach = {
        let svc = svc.clone();
        let who = owner_caller(user, org);
        tokio::spawn(async move { svc.attach_file(&who, blob, None, Some(space_id)).await })
    };
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = go.send(());
    let deleted = tokio::time::timeout(Duration::from_secs(15), join(delete))
        .await
        .expect("organization delete finished");
    assert!(
        deleted.is_ok(),
        "the delete itself must not deadlock: {deleted:?}"
    );
    let attached = tokio::time::timeout(Duration::from_secs(15), join(attach))
        .await
        .expect("space attach finished");
    assert!(
        matches!(attached, Err(WorkspaceError::NotFound)),
        "the Space is gone with its organization, no deadlock: {attached:?}"
    );
    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn my_drive_attach_races_organization_delete_and_is_not_found() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let user = owner(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000, true);
    let blob = ready_blob(&pool, org, user, 100, "text/plain", None).await;
    reservation(&pool, org, blob, 100, 3600.0).await;

    let (delete, go, started) = organization_delete(pool.clone(), org);
    let _ = started.await;
    let attach = {
        let svc = svc.clone();
        let who = owner_caller(user, org);
        tokio::spawn(async move { svc.attach_file(&who, blob, None, None).await })
    };
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = go.send(());
    let deleted = tokio::time::timeout(Duration::from_secs(15), join(delete))
        .await
        .expect("organization delete finished");
    assert!(
        deleted.is_ok(),
        "the delete itself must not deadlock: {deleted:?}"
    );
    let attached = tokio::time::timeout(Duration::from_secs(15), join(attach))
        .await
        .expect("attach finished");
    assert!(
        matches!(attached, Err(WorkspaceError::NotFound)),
        "the organization is gone: {attached:?}"
    );
    pool.close().await;
    db.finish().await;
}

/// The service over `pool` with its permission service and hooks kept, for tests that open
/// a share link inside a transaction of their own.
fn service_with_perm(
    pool: PgPool,
) -> (WorkspaceService, Arc<dyn PermissionService>, WorkspaceHooks) {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = WorkspaceHooks::builder()
        .with_storage_quota_bytes(1_000_000)
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap();
    let svc = WorkspaceService::new(pool, perm.clone(), hooks.clone());
    (svc, perm, hooks)
}

/// Writes the org tuples `role` gives `user`, as the member backfill would.
async fn write_org_tuples(pool: &PgPool, org: Uuid, user: Uuid, role: OrgRole) {
    let tuples = org_role_tuples(org, user, role).unwrap();
    if tuples.is_empty() {
        return;
    }
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// A text file asset attached by `user`, in My Drive or in `space_id`.
async fn text_asset(
    pool: &PgPool,
    svc: &WorkspaceService,
    org: Uuid,
    user: Uuid,
    space_id: Option<Uuid>,
) -> Uuid {
    let blob = ready_blob(pool, org, user, 100, "text/plain", None).await;
    reservation(pool, org, blob, 100, 3600.0).await;
    svc.attach_file(&caller(user, org), blob, None, space_id)
        .await
        .unwrap()
        .id
}

/// One viewer share link on `asset` created by `who`.
async fn viewer_link(
    svc: &WorkspaceService,
    who: &WorkspaceCaller,
    asset: Uuid,
) -> CreatedShareLink {
    svc.create_share_link(
        who,
        asset,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: None,
        },
    )
    .await
    .unwrap()
}

/// Transaction B begins before transaction A opens the link and commits, so B's `now()` is
/// the earlier instant: recording B's use must still satisfy the uses order check.
#[tokio::test]
async fn a_link_open_started_before_the_first_open_commits_still_records_use() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let opener = member(&pool, org).await;
    let (svc, perm, hooks) = service_with_perm(pool.clone());
    let asset = text_asset(&pool, &svc, org, owner, None).await;
    let link = viewer_link(&svc, &caller(owner, org), asset).await;

    let mut tx_b = pool.begin().await.unwrap();
    let _: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&mut *tx_b)
        .await
        .unwrap();

    let opened = svc
        .open_share_link(&caller(opener, org), &link.token)
        .await
        .unwrap();
    assert_eq!(opened.asset.id, asset);

    let b_caller = caller(opener, org);
    let ctx = WorkspaceContext::new(&b_caller, perm.as_ref(), &hooks);
    link_access(&mut tx_b, &ctx, &link.token)
        .await
        .expect("the earlier-started open records its use");
    tx_b.commit().await.unwrap();

    let (uses, ordered): (i64, Option<bool>) = sqlx::query_as(
        "SELECT count(*)::bigint, bool_and(last_used_at >= first_used_at) \
         FROM workspace_share_link_uses WHERE org_id = $1 AND link_id = $2 AND user_id = $3",
    )
    .bind(org)
    .bind(link.link.id)
    .bind(opener)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(uses, 1, "one use row for the concurrent opens");
    assert_eq!(
        ordered,
        Some(true),
        "last_used_at is never before first_used_at"
    );
    pool.close().await;
    db.finish().await;
}

/// Twenty opens of one link at once by one person: all succeed on the server's pool.
#[tokio::test]
async fn twenty_concurrent_opens_of_one_link_all_succeed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let opener = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000, true);
    let asset = text_asset(&pool, &svc, org, owner, None).await;
    let link = viewer_link(&svc, &caller(owner, org), asset).await;

    let mut handles = Vec::new();
    for _ in 0..20 {
        let svc = svc.clone();
        let who = caller(opener, org);
        let token = link.token.clone();
        handles.push(tokio::spawn(async move {
            svc.open_share_link(&who, &token).await
        }));
    }
    for handle in handles {
        match join(handle).await {
            Ok(opened) => assert_eq!(opened.asset.id, asset),
            Err(err) => panic!("concurrent open failed: {err:?}"),
        }
    }
    pool.close().await;
    db.finish().await;
}

/// Twenty link downloads at once on a link whose creator only edits the file's Space:
/// judging the creator's standing must not need a second pool connection.
#[tokio::test]
async fn twenty_concurrent_link_resolves_by_another_creator_all_succeed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let creator = member(&pool, org).await;
    write_org_tuples(&pool, org, owner, OrgRole::Member).await;
    write_org_tuples(&pool, org, creator, OrgRole::Member).await;
    let svc = service(pool.clone(), 1_000_000, true);

    let space = shared_space(&svc, &owner_caller(owner, org)).await;
    let asset = text_asset(&pool, &svc, org, creator, Some(space)).await;
    let link = viewer_link(&svc, &caller(owner, org), asset).await;
    let blob_id: Uuid = sqlx::query_scalar(
        "SELECT blob_id FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2",
    )
    .bind(org)
    .bind(asset)
    .fetch_one(&pool)
    .await
    .unwrap();

    let mut openers = Vec::new();
    for _ in 0..20 {
        openers.push(member(&pool, org).await);
    }
    let barrier = Arc::new(tokio::sync::Barrier::new(openers.len()));
    let mut handles = Vec::new();
    for opener in openers {
        let svc = svc.clone();
        let who = caller(opener, org);
        let reference = ShareLinkRef::Token(link.token.clone());
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            svc.resolve_link_download(&who, &reference, DownloadVariant::File)
                .await
        }));
    }
    for handle in handles {
        match join(handle).await {
            Ok(resolved) => {
                assert_eq!(resolved.blob_id, blob_id);
                assert_eq!(resolved.share_link_id, Some(link.link.id));
            }
            Err(err) => panic!("concurrent link resolve failed: {err:?}"),
        }
    }
    pool.close().await;
    db.finish().await;
}

/// Twenty listings of one Space at once: the Space check must run on the listing's own
/// transaction, or the pool runs out of second connections.
#[tokio::test]
async fn twenty_concurrent_space_listings_all_succeed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    write_org_tuples(&pool, org, owner, OrgRole::Member).await;
    let svc = service(pool.clone(), 1_000_000, true);
    let space = shared_space(&svc, &owner_caller(owner, org)).await;
    let asset = text_asset(&pool, &svc, org, owner, Some(space)).await;

    let barrier = Arc::new(tokio::sync::Barrier::new(20));
    let mut handles = Vec::new();
    for _ in 0..20 {
        let svc = svc.clone();
        let who = caller(owner, org);
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            let query = AssetListQuery {
                view: View::Space,
                space_id: Some(space),
                q: None,
                kinds: Vec::new(),
                owner_id: None,
                sort: AssetSort::default(),
                limit: 50,
            };
            barrier.wait().await;
            svc.list_assets(&who, &query, None).await
        }));
    }
    for handle in handles {
        match join(handle).await {
            Ok(page) => {
                assert_eq!(page.data.len(), 1);
                assert_eq!(page.data.first().map(|row| row.id), Some(asset));
            }
            Err(err) => panic!("concurrent listing failed: {err:?}"),
        }
    }
    pool.close().await;
    db.finish().await;
}

/// Twenty files moved from one Space to another at once: the checks on both Spaces must run on
/// the move's own transaction, which already holds the asset row.
#[tokio::test]
async fn twenty_concurrent_moves_between_spaces_all_succeed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    write_org_tuples(&pool, org, owner, OrgRole::Member).await;
    let svc = service(pool.clone(), 1_000_000, true);
    let from = shared_space(&svc, &owner_caller(owner, org)).await;
    let space = shared_space(&svc, &owner_caller(owner, org)).await;
    let mut assets = Vec::new();
    for _ in 0..20 {
        assets.push(text_asset(&pool, &svc, org, owner, Some(from)).await);
    }

    let barrier = Arc::new(tokio::sync::Barrier::new(assets.len()));
    let mut handles = Vec::new();
    for asset in assets {
        let svc = svc.clone();
        let who = caller(owner, org);
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            svc.move_asset(&who, asset, Some(space)).await
        }));
    }
    for handle in handles {
        match join(handle).await {
            Ok(view) => assert_eq!(view.space.map(|s| s.id), Some(space)),
            Err(err) => panic!("concurrent move failed: {err:?}"),
        }
    }
    pool.close().await;
    db.finish().await;
}
