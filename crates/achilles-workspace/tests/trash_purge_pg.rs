#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Permanent Trash purge against PostgreSQL: ledger and refs on purge, shared blobs under the
//! live-wins partition, legal holds, purge hooks, the hourly job, Empty Trash, the org-delete
//! cascade and purge racing restore and Empty Trash. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_core::error_codes::ErrorCode;
use achilles_core::workspace_hooks::{
    AssetPurgeHook, BoxFuture, HookActor, LegalHoldGuard, StorageHookError,
};
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::assets::purge::{
    EMPTY_TRASH_PAGE_SQL, PurgeOutcome, PurgeReason, purge_committed,
};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::storage::{
    PURGE_TRASH_PAGE_SQL, PgUploadReservationReleaser, run_purge_trash_once,
    run_storage_reconcile_once,
};
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

/// A legal-hold guard holding exactly the given assets.
struct HoldingGuard(Arc<HashSet<Uuid>>);

impl LegalHoldGuard<PgConnection> for HoldingGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            Ok(ids
                .iter()
                .copied()
                .filter(|id| self.0.contains(id))
                .collect())
        })
    }
}

/// Records every purge call as `(org, asset, kind)`.
struct RecordingHook(Arc<Mutex<Vec<(Uuid, Uuid, String)>>>);

impl AssetPurgeHook<PgConnection> for RecordingHook {
    fn name(&self) -> &'static str {
        "recording"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        org_id: Uuid,
        asset_id: Uuid,
        kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            self.0
                .lock()
                .unwrap()
                .push((org_id, asset_id, kind.as_str().to_owned()));
            Ok(())
        })
    }
}

/// Fails the purge of one asset, as a hook whose transaction must roll back.
struct FailingHook(Uuid);

impl AssetPurgeHook<PgConnection> for FailingHook {
    fn name(&self) -> &'static str {
        "failing"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            if asset_id == self.0 {
                Err(StorageHookError {
                    hook: "failing",
                    message: "refused".to_owned(),
                    is_retryable: false,
                })
            } else {
                Ok(())
            }
        })
    }
}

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

fn plain_hooks() -> WorkspaceHooks {
    WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap()
}

fn service(pool: PgPool, hooks: WorkspaceHooks) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    WorkspaceService::new(pool, perm, hooks)
}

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

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Purge Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn member(pool: &PgPool, org_id: Uuid, role: &str, tuples: OrgRole) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Purge Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@purge.test", user.simple());
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(&email)
    .bind(achilles_auth::email::normalize(&email))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    write_org_tuples(pool, org_id, user, tuples).await;
    user
}

fn caller(user: Uuid, org_id: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    }
}

fn owner_caller(user: Uuid, org_id: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    }
}

async fn ready_blob(
    pool: &PgPool,
    org_id: Uuid,
    by: Uuid,
    size: i64,
    detected: Option<&str>,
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
    .bind(org_id)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(detected.unwrap_or("application/octet-stream"))
    .bind(by)
    .bind(format!("blobs/{org_id}/{id}"))
    .bind(detected)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn reservation(pool: &PgPool, org_id: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org_id)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org_id)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

async fn ledger(pool: &PgPool, org_id: Uuid) -> (i64, i64, i64) {
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_optional(pool)
    .await
    .unwrap();
    row.unwrap_or((0, 0, 0))
}

async fn refs(pool: &PgPool, org_id: Uuid, blob: Uuid) -> Option<(i64, i32, i32)> {
    sqlx::query_as(
        "SELECT size_bytes, live_ref_count, trashed_ref_count FROM workspace_blob_refs \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org_id)
    .bind(blob)
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// The `blob.reclaim` jobs for one blob whose grace lands about 24 hours from now.
async fn reclaim_jobs(pool: &PgPool, org_id: Uuid, blob: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2 \
           AND abs(extract(epoch FROM run_at - now()) - 86400) < 300",
    )
    .bind(org_id)
    .bind(blob.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Seconds from now to each `blob.reclaim` job's `run_at` for one blob.
async fn reclaim_offsets(pool: &PgPool, org_id: Uuid, blob: Uuid) -> Vec<f64> {
    sqlx::query_scalar(
        "SELECT extract(epoch FROM run_at - now())::float8 FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2 \
         ORDER BY run_at",
    )
    .bind(org_id)
    .bind(blob.to_string())
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn count1(pool: &PgPool, sql: &str, org_id: Uuid, asset_id: Uuid) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
        .bind(org_id)
        .bind(asset_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Rows naming the asset in every asset-keyed table (audit history aside).
async fn asset_rows(pool: &PgPool, org_id: Uuid, asset_id: Uuid) -> i64 {
    count1(
        pool,
        "SELECT \
         (SELECT count(*) FROM workspace_assets WHERE org_id = $1 AND id = $2) \
         + (SELECT count(*) FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM workspace_asset_grants WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM workspace_asset_stars WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM workspace_share_links WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM crdt_heads WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM crdt_snapshots WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM permission_tuples WHERE org_id = $1 \
             AND ((object_type = 'asset' AND object_id = $2) \
                  OR (subject_type = 'asset' AND subject_id = $2)))",
        org_id,
        asset_id,
    )
    .await
}

async fn audit_count(pool: &PgPool, org_id: Uuid, action: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = $2")
        .bind(org_id)
        .bind(action)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A file asset of `owner` attached from a ready blob of `size`, with a thumbnail of
/// `thumb_size` when positive. Returns `(asset_id, blob_id, thumbnail_blob_id)`.
async fn file_with_thumbnail(
    pool: &PgPool,
    svc: &WorkspaceService,
    org_id: Uuid,
    owner: Uuid,
    size: i64,
    thumb_size: i64,
    space_id: Option<Uuid>,
) -> (Uuid, Uuid, Option<Uuid>) {
    let who = caller(owner, org_id);
    let blob = ready_blob(pool, org_id, owner, size, Some("image/jpeg")).await;
    reservation(pool, org_id, blob, size).await;
    let view = svc.attach_file(&who, blob, None, space_id).await.unwrap();
    let thumb = if thumb_size > 0 {
        let t = ready_blob(pool, org_id, owner, thumb_size, Some("image/webp")).await;
        reservation(pool, org_id, t, thumb_size).await;
        let prep = svc.prepare_thumbnail(&who, view.id).await.unwrap();
        svc.commit_thumbnail(&who, view.id, prep.version_id, t)
            .await
            .unwrap();
        Some(t)
    } else {
        None
    };
    (view.id, blob, thumb)
}

fn code_of(err: &WorkspaceError) -> ErrorCode {
    match err {
        WorkspaceError::NotFound => ErrorCode::NotFound,
        WorkspaceError::PermissionDenied => ErrorCode::PermissionDenied,
        WorkspaceError::AssetTrashed => ErrorCode::AssetTrashed,
        WorkspaceError::AssetLegalHold => ErrorCode::AssetLegalHold,
        WorkspaceError::Conflict(_) => ErrorCode::Conflict,
        other => panic!("unexpected error: {other:?}"),
    }
}

async fn join<T>(handle: tokio::task::JoinHandle<T>) -> T {
    match handle.await {
        Ok(value) => value,
        Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
        Err(err) => panic!("task did not finish: {err}"),
    }
}

/// Makes a trashed asset due for the hourly job while the `purge_at > trashed_at` check holds.
async fn make_due(pool: &PgPool, asset_id: Uuid, purge_minutes_ago: i32) {
    sqlx::query(
        "UPDATE workspace_assets \
         SET trashed_at = now() - interval '31 days', \
             purge_at = now() - ($1 * interval '1 minute') \
         WHERE id = $2",
    )
    .bind(purge_minutes_ago)
    .bind(asset_id)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn purge_trashed_file_with_two_versions_and_thumbnail_frees_bytes_and_schedules_reclaim() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let editor = member(&pool, org_id, "member", OrgRole::Member).await;
    let hooks = plain_hooks();
    let svc = service(pool.clone(), hooks.clone());
    let actor = owner_caller(owner, org_id).hook_actor();

    let (asset, blob, thumb) = file_with_thumbnail(&pool, &svc, org_id, owner, 100, 30, None).await;
    let thumb = thumb.unwrap();
    // A second version naming the same content and thumbnail, with its refs counted.
    let v2 = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id, is_pinned, created_by) \
         SELECT $3, org_id, asset_id, 2, blob_id, thumbnail_blob_id, is_pinned, created_by \
         FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2 AND version_number = 1",
    )
    .bind(org_id)
    .bind(asset)
    .bind(v2)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_blob_refs r SET live_ref_count = live_ref_count + 1 \
         WHERE r.org_id = $1 AND r.blob_id IN \
             (SELECT blob_id FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2 \
              UNION SELECT thumbnail_blob_id FROM workspace_file_versions \
              WHERE org_id = $1 AND asset_id = $2 AND thumbnail_blob_id IS NOT NULL)",
    )
    .bind(org_id)
    .bind(asset)
    .execute(&pool)
    .await
    .unwrap();
    svc.star_asset(&caller(owner, org_id), asset).await.unwrap();
    let email: String =
        sqlx::query_scalar("SELECT email FROM user_emails WHERE user_id = $1 AND is_primary")
            .bind(editor)
            .fetch_one(&pool)
            .await
            .unwrap();
    svc.create_grant(
        &owner_caller(owner, org_id),
        asset,
        achilles_workspace::assets::CreateGrant {
            target: achilles_workspace::assets::GrantTarget::Email(email),
            role: AssetRole::Editor,
            notify: false,
        },
    )
    .await
    .unwrap();

    svc.trash_asset(&owner_caller(owner, org_id), asset)
        .await
        .unwrap();
    assert_eq!(ledger(&pool, org_id).await, (0, 130, 0));

    let outcome = purge_committed(&pool, &hooks, org_id, asset, &actor, PurgeReason::Manual)
        .await
        .unwrap();
    assert_eq!(outcome, PurgeOutcome::Purged { freed_bytes: 130 });
    assert_eq!(ledger(&pool, org_id).await, (0, 0, 0));
    assert_eq!(refs(&pool, org_id, blob).await, None);
    assert_eq!(refs(&pool, org_id, thumb).await, None);
    assert_eq!(reclaim_jobs(&pool, org_id, blob).await, 1);
    assert_eq!(reclaim_jobs(&pool, org_id, thumb).await, 1);
    for (each_blob, label) in [(blob, "content"), (thumb, "thumbnail")] {
        let offsets = reclaim_offsets(&pool, org_id, each_blob).await;
        assert_eq!(offsets.len(), 1, "{label} reclaim jobs");
        for offset in offsets {
            assert!(
                (offset - 86_400.0).abs() < 60.0,
                "{label} run_at is {offset}s out, not 24 h"
            );
        }
    }
    assert_eq!(asset_rows(&pool, org_id, asset).await, 0);
    assert_eq!(
        audit_count(&pool, org_id, "workspace.asset_purged").await,
        1
    );
    let reason: Option<String> = sqlx::query_scalar(
        "SELECT metadata->>'reason' FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.asset_purged'",
    )
    .bind(org_id)
    .fetch_optional(&pool)
    .await
    .unwrap();
    assert_eq!(reason.as_deref(), Some("manual"));

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn shared_blob_purge_keeps_live_copy_then_frees_on_second_purge() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let hooks = plain_hooks();
    let svc = service(pool.clone(), hooks.clone());
    let actor = owner_caller(owner, org_id).hook_actor();

    let (a, blob, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 100, 0, None).await;
    let b = svc
        .duplicate_asset(&owner_caller(owner, org_id), a, None)
        .await
        .unwrap()
        .id;
    svc.trash_asset(&owner_caller(owner, org_id), b)
        .await
        .unwrap();
    assert_eq!(ledger(&pool, org_id).await, (100, 0, 0));

    let outcome = purge_committed(&pool, &hooks, org_id, b, &actor, PurgeReason::Manual)
        .await
        .unwrap();
    assert_eq!(outcome, PurgeOutcome::Purged { freed_bytes: 0 });
    assert_eq!(refs(&pool, org_id, blob).await, Some((100, 1, 0)));
    assert_eq!(ledger(&pool, org_id).await, (100, 0, 0));
    assert_eq!(reclaim_jobs(&pool, org_id, blob).await, 0);

    svc.trash_asset(&owner_caller(owner, org_id), a)
        .await
        .unwrap();
    let outcome = purge_committed(&pool, &hooks, org_id, a, &actor, PurgeReason::Manual)
        .await
        .unwrap();
    assert_eq!(outcome, PurgeOutcome::Purged { freed_bytes: 100 });
    assert_eq!(refs(&pool, org_id, blob).await, None);
    assert_eq!(ledger(&pool, org_id).await, (0, 0, 0));
    assert_eq!(reclaim_jobs(&pool, org_id, blob).await, 1);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn two_trashed_copies_sharing_a_blob_free_bytes_only_on_second_purge() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let hooks = plain_hooks();
    let svc = service(pool.clone(), hooks.clone());
    let actor = owner_caller(owner, org_id).hook_actor();

    let (a, blob, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 100, 0, None).await;
    let b = svc
        .duplicate_asset(&owner_caller(owner, org_id), a, None)
        .await
        .unwrap()
        .id;
    svc.trash_asset(&owner_caller(owner, org_id), a)
        .await
        .unwrap();
    svc.trash_asset(&owner_caller(owner, org_id), b)
        .await
        .unwrap();
    assert_eq!(ledger(&pool, org_id).await, (0, 100, 0));

    let outcome = purge_committed(&pool, &hooks, org_id, a, &actor, PurgeReason::Manual)
        .await
        .unwrap();
    assert_eq!(outcome, PurgeOutcome::Purged { freed_bytes: 0 });
    assert_eq!(refs(&pool, org_id, blob).await, Some((100, 0, 1)));
    assert_eq!(ledger(&pool, org_id).await, (0, 100, 0));
    assert_eq!(reclaim_jobs(&pool, org_id, blob).await, 0);

    let outcome = purge_committed(&pool, &hooks, org_id, b, &actor, PurgeReason::Manual)
        .await
        .unwrap();
    assert_eq!(outcome, PurgeOutcome::Purged { freed_bytes: 100 });
    assert_eq!(refs(&pool, org_id, blob).await, None);
    assert_eq!(ledger(&pool, org_id).await, (0, 0, 0));
    assert_eq!(reclaim_jobs(&pool, org_id, blob).await, 1);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn purge_of_a_live_asset_is_not_trashed_and_writes_nothing() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let hooks = plain_hooks();
    let svc = service(pool.clone(), hooks.clone());
    let actor = owner_caller(owner, org_id).hook_actor();

    let (asset, blob, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 100, 0, None).await;
    let before = ledger(&pool, org_id).await;
    let outcome = purge_committed(&pool, &hooks, org_id, asset, &actor, PurgeReason::Manual)
        .await
        .unwrap();
    assert_eq!(outcome, PurgeOutcome::NotTrashed);
    assert_eq!(ledger(&pool, org_id).await, before);
    assert_eq!(refs(&pool, org_id, blob).await, Some((100, 1, 0)));
    assert_eq!(reclaim_jobs(&pool, org_id, blob).await, 0);
    assert_eq!(
        audit_count(&pool, org_id, "workspace.asset_purged").await,
        0
    );

    let err = svc
        .purge_asset(&owner_caller(owner, org_id), asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "conflict", "{err:?}");

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn legal_hold_blocks_manual_purge_and_empty_trash_but_not_other_assets() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let (held_asset, held_blob, _) =
        file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
    let (free_asset, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 20, 0, None).await;
    svc.trash_asset(&owner_caller(owner, org_id), held_asset)
        .await
        .unwrap();
    svc.trash_asset(&owner_caller(owner, org_id), free_asset)
        .await
        .unwrap();
    let before = ledger(&pool, org_id).await;

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(HoldingGuard(Arc::new(HashSet::from([
            held_asset,
        ])))))
        .build()
        .unwrap();
    let actor = owner_caller(owner, org_id).hook_actor();
    let outcome = purge_committed(
        &pool,
        &hooks,
        org_id,
        held_asset,
        &actor,
        PurgeReason::Manual,
    )
    .await
    .unwrap();
    assert_eq!(outcome, PurgeOutcome::Held);
    assert_eq!(ledger(&pool, org_id).await, before);
    assert_eq!(refs(&pool, org_id, held_blob).await, Some((10, 0, 1)));

    let guarded = service(pool.clone(), hooks);
    let err = guarded
        .purge_asset(&owner_caller(owner, org_id), held_asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "asset_legal_hold", "{err:?}");

    let emptied = guarded
        .empty_trash(&owner_caller(owner, org_id), 500, None)
        .await
        .unwrap();
    assert_eq!(emptied.purged_count, 1);
    assert_eq!(emptied.skipped_held_count, 1);
    assert!(!emptied.has_more);
    let still: Option<bool> =
        sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
            .bind(held_asset)
            .fetch_optional(&pool)
            .await
            .unwrap();
    assert_eq!(still, Some(true));
    assert_eq!(
        audit_count(&pool, org_id, "workspace.asset_purged").await,
        1
    );
    assert_eq!(
        audit_count(&pool, org_id, "workspace.trash_emptied").await,
        1
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn purge_hooks_run_inside_the_transaction_and_a_failure_rolls_back() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let actor = owner_caller(owner, org_id).hook_actor();

    let (asset, _blob, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
    svc.trash_asset(&owner_caller(owner, org_id), asset)
        .await
        .unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(RecordingHook(Arc::clone(&calls))))
        .build()
        .unwrap();
    let outcome = purge_committed(&pool, &hooks, org_id, asset, &actor, PurgeReason::Manual)
        .await
        .unwrap();
    assert_eq!(outcome, PurgeOutcome::Purged { freed_bytes: 10 });
    assert_eq!(
        *calls.lock().unwrap(),
        vec![(org_id, asset, "file".to_owned())]
    );

    let (asset2, blob2, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
    svc.trash_asset(&owner_caller(owner, org_id), asset2)
        .await
        .unwrap();
    let before = ledger(&pool, org_id).await;
    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(FailingHook(asset2)))
        .build()
        .unwrap();
    let err = purge_committed(&pool, &hooks, org_id, asset2, &actor, PurgeReason::Manual)
        .await
        .unwrap_err();
    assert!(matches!(err, WorkspaceError::Hook(_)), "{err:?}");
    assert_eq!(ledger(&pool, org_id).await, before);
    assert_eq!(refs(&pool, org_id, blob2).await, Some((10, 0, 1)));
    let still: Option<bool> =
        sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
            .bind(asset2)
            .fetch_optional(&pool)
            .await
            .unwrap();
    assert_eq!(still, Some(true));
    assert_eq!(
        audit_count(&pool, org_id, "workspace.asset_purged").await,
        1
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn purge_job_pages_due_assets_and_skips_future_held_and_failing() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let mut assets = Vec::new();
    for _ in 0..5 {
        let (asset, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
        svc.trash_asset(&owner_caller(owner, org_id), asset)
            .await
            .unwrap();
        assets.push(asset);
    }
    // Keyset order is due, held, failing, late, then the future one: a pass that stopped at
    // the failing asset would never reach `late`, across the one-asset pages.
    let (due, held, failing, late, future) =
        (assets[0], assets[1], assets[2], assets[3], assets[4]);
    make_due(&pool, due, 180).await;
    make_due(&pool, held, 120).await;
    make_due(&pool, failing, 60).await;
    make_due(&pool, late, 30).await;

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(HoldingGuard(Arc::new(HashSet::from([held])))))
        .with_purge_hook(Arc::new(FailingHook(failing)))
        .build()
        .unwrap();
    let report = run_purge_trash_once(&pool, &hooks, 1).await.unwrap();
    assert_eq!(report.purged, 2);
    assert_eq!(report.held, 1);
    assert_eq!(report.failed, 1);
    assert_eq!(asset_rows(&pool, org_id, due).await, 0);
    assert_eq!(asset_rows(&pool, org_id, late).await, 0);
    for kept in [held, failing, future] {
        let still: Option<bool> =
            sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
                .bind(kept)
                .fetch_optional(&pool)
                .await
                .unwrap();
        assert_eq!(still, Some(true), "asset {kept} must survive the pass");
    }
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT actor_type, metadata->>'reason' FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.asset_purged'",
    )
    .bind(org_id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    for (actor_type, reason) in &rows {
        assert_eq!(actor_type, "system");
        assert_eq!(reason, "expired");
    }

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_purges_only_callers_trash_and_reports_has_more() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let other = member(&pool, org_id, "member", OrgRole::Member).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    // The other's file in a Space the owner manages (default Edit lets the other add it):
    // Empty Trash follows the Trash list set, so the manager purges it too.
    let space = svc
        .create_space(
            &me,
            CreateSpace {
                name: "Managed".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let (managed, _, _) =
        file_with_thumbnail(&pool, &svc, org_id, other, 10, 0, Some(space.id)).await;
    svc.trash_asset(&me, managed).await.unwrap();

    let mut own = Vec::new();
    for _ in 0..3 {
        let (asset, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
        svc.trash_asset(&me, asset).await.unwrap();
        own.push(asset);
    }
    let (theirs, _, _) = file_with_thumbnail(&pool, &svc, org_id, other, 10, 0, None).await;
    svc.trash_asset(&caller(other, org_id), theirs)
        .await
        .unwrap();

    let first = svc.empty_trash(&me, 1, None).await.unwrap();
    assert_eq!(first.purged_count, 1);
    assert_eq!(first.skipped_held_count, 0);
    assert!(first.has_more);
    assert_eq!(
        audit_count(&pool, org_id, "workspace.trash_emptied").await,
        1
    );

    let rest = svc.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(rest.purged_count, 3);
    assert_eq!(rest.skipped_held_count, 0);
    assert!(!rest.has_more);
    assert_eq!(
        audit_count(&pool, org_id, "workspace.asset_purged").await,
        4
    );
    assert_eq!(
        audit_count(&pool, org_id, "workspace.trash_emptied").await,
        2
    );
    for gone in [managed, own[0], own[1], own[2]] {
        assert_eq!(asset_rows(&pool, org_id, gone).await, 0);
    }
    let still: Option<bool> =
        sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
            .bind(theirs)
            .fetch_optional(&pool)
            .await
            .unwrap();
    assert_eq!(still, Some(true));

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn organization_delete_cascades_live_trashed_and_crdt_rows_cleanly() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    file_with_thumbnail(&pool, &svc, org_id, owner, 40, 0, None).await;
    let (trashed, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 50, 10, None).await;
    svc.trash_asset(&me, trashed).await.unwrap();
    let reserved_blob = ready_blob(&pool, org_id, owner, 70, None).await;
    reservation(&pool, org_id, reserved_blob, 70).await;

    let doc = svc
        .create_asset(
            &me,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Spec".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    let snapshot = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_snapshots \
         (id, org_id, asset_id, generation, compacted_seq, kind, size_bytes, sha256, \
          compression, storage_backend) \
         VALUES ($1, $2, $3, 1, 1, 'checkpoint', 123, $4, 'zstd', 'pg')",
    )
    .bind(snapshot)
    .bind(org_id)
    .bind(doc)
    .bind(vec![3_u8; 32])
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_heads \
         (id, org_id, asset_id, generation, last_seq, compacted_seq, current_snapshot_id) \
         VALUES ($1, $2, $3, 1, 1, 1, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(doc)
    .bind(snapshot)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
         VALUES ($1, $2, $3, 1, 1, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(doc)
    .bind(vec![1_u8])
    .execute(&pool)
    .await
    .unwrap();
    let pinned = ready_blob(&pool, org_id, owner, 90, None).await;
    sqlx::query(
        "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(doc)
    .bind(snapshot)
    .bind(pinned)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org_id)
        .execute(&pool)
        .await
        .unwrap();
    for table in [
        "workspace_assets",
        "workspace_file_versions",
        "workspace_asset_grants",
        "workspace_asset_stars",
        "workspace_share_links",
        "workspace_blob_refs",
        "workspace_org_storage",
        "workspace_upload_reservations",
        "crdt_heads",
        "crdt_updates",
        "crdt_snapshots",
        "crdt_snapshot_blob_pins",
        "crdt_snapshot_payloads",
        "blobs",
        "scheduled_jobs",
    ] {
        let left: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM {table} WHERE org_id = $1"
        )))
        .bind(org_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(left, 0, "{table} keeps org rows");
    }

    pool.close().await;
    db.finish().await;
}

/// The ledger before a fresh reconcile equals the ledger after it, and nothing is negative.
async fn assert_reconcile_agrees(pool: &PgPool, org_id: Uuid) {
    let before = ledger(pool, org_id).await;
    assert!(
        before.0 >= 0 && before.1 >= 0 && before.2 >= 0,
        "{before:?}"
    );
    run_storage_reconcile_once(pool).await.unwrap();
    assert_eq!(before, ledger(pool, org_id).await);
}

#[tokio::test]
async fn purge_races_restore_empty_trash_and_shared_purges_without_drift() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let hooks = Arc::new(plain_hooks());
    let svc = service(pool.clone(), (*hooks).clone());

    for _round in 0..20 {
        // Purge racing restore of the same asset: exactly one side wins cleanly.
        let org_id = org(&pool).await;
        let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
        let (asset, blob, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 100, 0, None).await;
        svc.trash_asset(&owner_caller(owner, org_id), asset)
            .await
            .unwrap();
        let (p_pool, p_hooks) = (pool.clone(), Arc::clone(&hooks));
        let purge = tokio::spawn(async move {
            purge_committed(
                &p_pool,
                &p_hooks,
                org_id,
                asset,
                &HookActor::system(),
                PurgeReason::Manual,
            )
            .await
        });
        let (r_svc, r_caller) = (svc.clone(), owner_caller(owner, org_id));
        let restore = tokio::spawn(async move { r_svc.restore_asset(&r_caller, asset).await });
        let outcome = join(purge).await.unwrap();
        assert!(
            matches!(
                outcome,
                PurgeOutcome::Purged { .. } | PurgeOutcome::NotTrashed | PurgeOutcome::Gone
            ),
            "purge outcome {outcome:?}"
        );
        match join(restore).await {
            Ok(_) => {}
            Err(WorkspaceError::NotFound | WorkspaceError::Conflict(_)) => {}
            Err(other) => panic!("restore error {other:?}"),
        }
        let live: Option<bool> =
            sqlx::query_scalar("SELECT trashed_at IS NULL FROM workspace_assets WHERE id = $1")
                .bind(asset)
                .fetch_optional(&pool)
                .await
                .unwrap();
        match live {
            Some(true) => assert_eq!(refs(&pool, org_id, blob).await, Some((100, 1, 0))),
            Some(false) => panic!("the asset is neither live nor gone"),
            None => assert_eq!(refs(&pool, org_id, blob).await, None),
        }
        assert_reconcile_agrees(&pool, org_id).await;

        // Purge racing Empty Trash: the asset ends purged exactly once.
        let org_id = org(&pool).await;
        let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
        let (asset, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 100, 0, None).await;
        svc.trash_asset(&owner_caller(owner, org_id), asset)
            .await
            .unwrap();
        let (p_pool, p_hooks) = (pool.clone(), Arc::clone(&hooks));
        let purge = tokio::spawn(async move {
            purge_committed(
                &p_pool,
                &p_hooks,
                org_id,
                asset,
                &HookActor::system(),
                PurgeReason::EmptyTrash,
            )
            .await
        });
        let (e_svc, e_caller) = (svc.clone(), owner_caller(owner, org_id));
        let empty = tokio::spawn(async move { e_svc.empty_trash(&e_caller, 100, None).await });
        let outcome = join(purge).await.unwrap();
        assert!(
            matches!(
                outcome,
                PurgeOutcome::Purged { .. } | PurgeOutcome::Gone | PurgeOutcome::NotTrashed
            ),
            "purge outcome {outcome:?}"
        );
        let emptied = join(empty).await.unwrap();
        assert_eq!(emptied.failed_count, 0, "{emptied:?}");
        assert!(emptied.purged_count <= 1, "{emptied:?}");
        assert_eq!(asset_rows(&pool, org_id, asset).await, 0);
        assert_reconcile_agrees(&pool, org_id).await;

        // Two purges of two trashed copies sharing one blob: bytes freed once, one reclaim.
        let org_id = org(&pool).await;
        let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
        let (a, blob, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 100, 0, None).await;
        let b = svc
            .duplicate_asset(&owner_caller(owner, org_id), a, None)
            .await
            .unwrap()
            .id;
        svc.trash_asset(&owner_caller(owner, org_id), a)
            .await
            .unwrap();
        svc.trash_asset(&owner_caller(owner, org_id), b)
            .await
            .unwrap();
        let mut handles = Vec::new();
        for asset in [a, b] {
            let (p_pool, p_hooks) = (pool.clone(), Arc::clone(&hooks));
            handles.push(tokio::spawn(async move {
                purge_committed(
                    &p_pool,
                    &p_hooks,
                    org_id,
                    asset,
                    &HookActor::system(),
                    PurgeReason::Manual,
                )
                .await
            }));
        }
        let mut freed_total = 0_i64;
        for handle in handles {
            match join(handle).await.unwrap() {
                PurgeOutcome::Purged { freed_bytes } => freed_total += freed_bytes,
                other => panic!("purge outcome {other:?}"),
            }
        }
        assert_eq!(freed_total, 100);
        assert_eq!(refs(&pool, org_id, blob).await, None);
        assert_eq!(ledger(&pool, org_id).await, (0, 0, 0));
        assert!(reclaim_jobs(&pool, org_id, blob).await >= 1);
        assert_reconcile_agrees(&pool, org_id).await;
    }

    pool.close().await;
    db.finish().await;
}

/// Removes one manager's Space manager tuples the first time the decoy asset is purged, as a
/// concurrent role removal landing between the candidate listing and the next purge would.
struct RevokeManagerHook {
    decoy: Uuid,
    space_id: Uuid,
    manager: Uuid,
    done: Arc<Mutex<bool>>,
}

impl AssetPurgeHook<PgConnection> for RevokeManagerHook {
    fn name(&self) -> &'static str {
        "revoke-manager"
    }

    fn purge_asset<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            if asset_id == self.decoy && !*self.done.lock().unwrap() {
                *self.done.lock().unwrap() = true;
                sqlx::query(
                    "DELETE FROM permission_tuples \
                     WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
                       AND subject_type = 'user' AND subject_id = $3 AND relation = 'manager'",
                )
                .bind(org_id)
                .bind(self.space_id)
                .bind(self.manager)
                .execute(&mut *conn)
                .await
                .map_err(|cause| StorageHookError {
                    hook: "revoke-manager",
                    message: cause.to_string(),
                    is_retryable: false,
                })?;
            }
            Ok(())
        })
    }
}

#[tokio::test]
async fn empty_trash_rechecks_the_callers_right_on_the_locked_row() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let manager = member(&pool, org_id, "member", OrgRole::Member).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);
    let space = svc
        .create_space(
            &me,
            CreateSpace {
                name: "Managed".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::View),
                team_id: None,
                icon: None,
                manager_ids: vec![owner, manager],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let (target, _, _) =
        file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, Some(space.id)).await;
    svc.trash_asset(&me, target).await.unwrap();
    let (decoy, _, _) =
        file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, Some(space.id)).await;
    svc.trash_asset(&me, decoy).await.unwrap();

    // The manager is listed with both candidates; purging the decoy (newest first) revokes
    // the manager role inside that transaction, so the target must survive the re-check.
    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(RevokeManagerHook {
            decoy,
            space_id: space.id,
            manager,
            done: Arc::new(Mutex::new(false)),
        }))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let emptied = guarded
        .empty_trash(&caller(manager, org_id), 500, None)
        .await
        .unwrap();
    assert_eq!(emptied.purged_count, 1);
    assert_eq!(
        emptied.skipped_refused_count, 1,
        "the refused asset is reported"
    );
    assert_eq!(asset_rows(&pool, org_id, decoy).await, 0);
    let still: Option<bool> =
        sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
            .bind(target)
            .fetch_optional(&pool)
            .await
            .unwrap();
    assert_eq!(still, Some(true), "target purged after the right was lost");

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_does_not_starve_purgeable_assets_behind_held_ones() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    let mut purgeable = Vec::new();
    for _ in 0..2 {
        let (asset, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
        svc.trash_asset(&me, asset).await.unwrap();
        purgeable.push(asset);
    }
    let mut held_assets = Vec::new();
    for _ in 0..3 {
        let (asset, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
        svc.trash_asset(&me, asset).await.unwrap();
        held_assets.push(asset);
    }

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(HoldingGuard(Arc::new(
            held_assets.iter().copied().collect(),
        ))))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let emptied = guarded.empty_trash(&me, 2, None).await.unwrap();
    assert_eq!(emptied.purged_count, 2);
    assert_eq!(emptied.skipped_held_count, 3);
    assert!(!emptied.has_more);
    for gone in &purgeable {
        assert_eq!(asset_rows(&pool, org_id, *gone).await, 0);
    }
    for kept in &held_assets {
        let still: Option<bool> =
            sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
                .bind(*kept)
                .fetch_optional(&pool)
                .await
                .unwrap();
        assert_eq!(still, Some(true));
    }

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn purge_trash_page_query_keeps_its_index_under_a_generic_plan() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;

    // A table shaped like a large org's: mostly live assets, a slice of Trash
    // due and not yet due, so a scan would dwarf the index walk.
    for (count, trashed, purge) in [
        (20_000, "NULL", "NULL"),
        (
            2_000,
            "now() - interval '40 days'",
            "now() - interval '10 days'",
        ),
        (2_000, "now()", "now() + interval '30 days'"),
    ] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "INSERT INTO workspace_assets \
             (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
             SELECT gen_random_uuid(), '{org_id}'::uuid, 'doc', 'Plan', '{owner}'::uuid, \
                    {trashed}, {purge} \
             FROM generate_series(1, {count})"
        )))
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query("ANALYZE workspace_assets")
        .execute(&pool)
        .await
        .unwrap();

    // The hourly job's own page query as a prepared statement, explained under a
    // forced generic plan: the plan the planner settles on after repeated
    // executions, where the cursor parameters are unknown. The keyset bound
    // must stay an index condition there; wrapped in `IS NULL OR`, it degrades
    // to a filter the index scan walks past on every page.
    let mut conn = pool.acquire().await.unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "PREPARE purge_page_probe(text, uuid, bigint) AS {PURGE_TRASH_PAGE_SQL}"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("SET plan_cache_mode = force_generic_plan")
        .execute(&mut *conn)
        .await
        .unwrap();
    let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(
        "EXPLAIN EXECUTE purge_page_probe('-infinity', \
         '00000000-0000-0000-0000-000000000000', 100)",
    ))
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let plan = rows.join("\n");
    assert!(
        plan.contains("Index Scan using idx_workspace_assets_purge_at"),
        "generic plan scans instead of using the purge index:\n{plan}"
    );
    let index_cond = plan
        .lines()
        .find(|line| line.contains("Index Cond:"))
        .unwrap_or_default();
    assert!(
        index_cond.contains("ROW(purge_at, id) >"),
        "the keyset bound is not an index condition under the generic plan:\n{plan}"
    );
    assert!(
        !plan.contains("Seq Scan"),
        "generic plan seq-scans:\n{plan}"
    );
    drop(conn);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_page_query_keeps_its_index_under_a_generic_plan() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;

    // A table shaped like a large org's Trash: 45,000 live assets and 5,000
    // trashed ones owned by the caller, so a scan-and-sort per page would dwarf
    // the index walk the keyset intends.
    for sql in [
        format!(
            "INSERT INTO workspace_assets \
             (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
             SELECT gen_random_uuid(), '{org_id}'::uuid, 'doc', 'Plan', '{owner}'::uuid, \
                    NULL, NULL \
             FROM generate_series(1, 45000)"
        ),
        format!(
            "INSERT INTO workspace_assets \
             (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
             SELECT gen_random_uuid(), '{org_id}'::uuid, 'doc', 'Plan', '{owner}'::uuid, \
                    now() - (g * interval '1 minute'), \
                    now() - (g * interval '1 minute') + interval '30 days' \
             FROM generate_series(1, 5000) AS g"
        ),
    ] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query("ANALYZE workspace_assets")
        .execute(&pool)
        .await
        .unwrap();

    // The Empty Trash page query as a prepared statement, explained under a
    // forced generic plan: the keyset bound must stay an index condition there.
    let mut conn = pool.acquire().await.unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "PREPARE trash_page_probe(uuid, uuid, text, uuid, bigint) \
         AS {EMPTY_TRASH_PAGE_SQL}"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("SET plan_cache_mode = force_generic_plan")
        .execute(&mut *conn)
        .await
        .unwrap();
    let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN EXECUTE trash_page_probe('{org_id}', '{owner}', \
         '+infinity', '00000000-0000-0000-0000-000000000000', 100)"
    )))
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let plan = rows.join("\n");
    // Either trashed index may win here: every trashed row in this seed is the
    // caller's, so the org index's filter removes nothing and the narrower index is
    // the cheaper order. The property that matters is the keyset bound staying an
    // index condition; the owner index is asserted where other people's rows would
    // be walked instead (empty_trash_page_reads_only_the_callers_rows_...).
    assert!(
        plan.contains("idx_workspace_assets_org_owner_trashed_at")
            || plan.contains("idx_workspace_assets_org_trashed_at"),
        "generic plan scans instead of using a trash index:\n{plan}"
    );
    let index_cond = plan
        .lines()
        .find(|line| line.contains("Index Cond:"))
        .unwrap_or_default();
    assert!(
        index_cond.contains("ROW(trashed_at, id) <") || index_cond.contains("(trashed_at, id) <"),
        "the keyset bound is not an index condition under the generic plan:\n{plan}"
    );
    assert!(
        !plan.contains("Seq Scan"),
        "generic plan seq-scans:\n{plan}"
    );
    drop(conn);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_stops_scanning_at_the_row_bound_and_reports_more() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);

    // More held rows than one call may scan, newest first, with one purgeable
    // asset older than all of them: the walk must stop at its row bound
    // instead of scanning on to it, and say more rows are left.
    let held_ids: Vec<Uuid> = (0..1010).map(|_| Uuid::now_v7()).collect();
    let ages: Vec<i32> = (0..1010).collect();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT u.id, $1, 'doc', 'Held', $2, \
                now() - (u.age || ' minutes')::interval, \
                now() - (u.age || ' minutes')::interval + interval '30 days' \
         FROM unnest($3::uuid[], $4::int[]) AS u(id, age)",
    )
    .bind(org_id)
    .bind(owner)
    .bind(&held_ids)
    .bind(&ages)
    .execute(&pool)
    .await
    .unwrap();
    let purgeable = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         VALUES ($1, $2, 'doc', 'Purgeable', $3, now() - interval '5000 minutes', \
                 now() - interval '5000 minutes' + interval '30 days')",
    )
    .bind(purgeable)
    .bind(org_id)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(HoldingGuard(Arc::new(
            held_ids.iter().copied().collect(),
        ))))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let emptied = guarded.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(
        emptied.purged_count, 0,
        "the bound stops the walk before it"
    );
    assert_eq!(emptied.skipped_held_count, 1000, "one bounded scan");
    assert!(emptied.has_more, "unscanned purgeable rows remain");
    assert!(emptied.next_cursor.is_some(), "the walk can continue");
    assert_eq!(asset_rows(&pool, org_id, purgeable).await, 1);

    // Continuing after the first call's cursor reaches the purgeable asset behind
    // the held rows instead of rescanning the same thousand from the top.
    let next_cursor = emptied.next_cursor.clone().unwrap();
    let emptied = guarded
        .empty_trash(&me, 500, Some(&next_cursor))
        .await
        .unwrap();
    assert_eq!(emptied.purged_count, 1, "the asset behind the held rows");
    assert_eq!(
        emptied.skipped_held_count, 10,
        "only the unscanned held rows"
    );
    assert!(!emptied.has_more);
    assert_eq!(emptied.next_cursor, None, "the walk reached the end");
    assert_eq!(asset_rows(&pool, org_id, purgeable).await, 0);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_continues_past_a_failing_asset_and_reports_it() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    // Trashed oldest first, so the walk meets newest, middle (failing), oldest.
    let (oldest, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
    let (middle, middle_blob, _) =
        file_with_thumbnail(&pool, &svc, org_id, owner, 20, 0, None).await;
    let (newest, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 30, 0, None).await;
    for asset in [oldest, middle, newest] {
        svc.trash_asset(&me, asset).await.unwrap();
    }

    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(FailingHook(middle)))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let emptied = guarded.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(emptied.purged_count, 2);
    assert_eq!(emptied.skipped_held_count, 0);
    assert_eq!(emptied.failed_count, 1);
    assert!(!emptied.has_more);
    assert_eq!(asset_rows(&pool, org_id, oldest).await, 0);
    assert_eq!(asset_rows(&pool, org_id, newest).await, 0);
    let still: Option<bool> =
        sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
            .bind(middle)
            .fetch_optional(&pool)
            .await
            .unwrap();
    assert_eq!(still, Some(true));
    assert_eq!(refs(&pool, org_id, middle_blob).await, Some((20, 0, 1)));
    assert_eq!(ledger(&pool, org_id).await, (0, 20, 0));
    assert_eq!(
        audit_count(&pool, org_id, "workspace.asset_purged").await,
        2
    );
    assert_eq!(
        audit_count(&pool, org_id, "workspace.trash_emptied").await,
        1
    );
    let failed: Option<String> = sqlx::query_scalar(
        "SELECT metadata->>'failedCount' FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.trash_emptied'",
    )
    .bind(org_id)
    .fetch_optional(&pool)
    .await
    .unwrap();
    assert_eq!(failed.as_deref(), Some("1"));

    pool.close().await;
    db.finish().await;
}

/// Purges `target` with a plain-hooks purge the first time Empty Trash asks about holds, as a
/// concurrent purge landing between the candidate listing and the walk would. Holds nothing.
struct VanishGuard {
    target: Uuid,
    pool: PgPool,
    done: Arc<Mutex<bool>>,
}

impl LegalHoldGuard<PgConnection> for VanishGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        org_id: Uuid,
        _object_type: &'a str,
        _ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            {
                let mut done = self.done.lock().unwrap();
                if *done {
                    return Ok(Vec::new());
                }
                *done = true;
            }
            purge_committed(
                &self.pool,
                &plain_hooks(),
                org_id,
                self.target,
                &HookActor::system(),
                PurgeReason::Manual,
            )
            .await
            .map_err(|cause| StorageHookError {
                hook: "vanish",
                message: cause.to_string(),
                is_retryable: false,
            })?;
            Ok(Vec::new())
        })
    }
}

#[tokio::test]
async fn empty_trash_counts_a_concurrently_purged_asset_as_gone_not_failed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    // B trashed first, A newest: the walk meets A before B, and the guard purge of B lands
    // between the listing and B's turn.
    let (b, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
    let (a, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 20, 0, None).await;
    svc.trash_asset(&me, b).await.unwrap();
    svc.trash_asset(&me, a).await.unwrap();

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(VanishGuard {
            target: b,
            pool: pool.clone(),
            done: Arc::new(Mutex::new(false)),
        }))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let emptied = guarded.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(emptied.purged_count, 1);
    assert_eq!(emptied.skipped_held_count, 0);
    assert_eq!(emptied.failed_count, 0);
    assert!(!emptied.has_more);
    assert_eq!(asset_rows(&pool, org_id, a).await, 0);
    assert_eq!(asset_rows(&pool, org_id, b).await, 0);
    let failed: Option<String> = sqlx::query_scalar(
        "SELECT metadata->>'failedCount' FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.trash_emptied'",
    )
    .bind(org_id)
    .fetch_optional(&pool)
    .await
    .unwrap();
    assert_eq!(failed.as_deref(), Some("0"));

    // The single purge of the gone asset keeps answering 404 not_found.
    let err = guarded.purge_asset(&me, b).await.unwrap_err();
    assert_eq!(code_of(&err).as_str(), "not_found", "{err:?}");

    pool.close().await;
    db.finish().await;
}

#[path = "support/events.rs"]
mod events;

use events::{Events, Recorded};

/// The `workspace_trash_purge_held` events with trigger `empty_trash`, in order.
fn held_empty_trash_events(events: &Events) -> Vec<Recorded> {
    events
        .recorded()
        .into_iter()
        .filter(|event| {
            event.field("metric").as_deref() == Some("workspace_trash_purge_held")
                && event.field("trigger").as_deref() == Some("empty_trash")
        })
        .collect()
}

#[tokio::test]
async fn empty_trash_emits_a_held_metric_for_each_pre_check_held_asset() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    let mut held_assets = Vec::new();
    for _ in 0..2 {
        let (asset, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 10, 0, None).await;
        svc.trash_asset(&me, asset).await.unwrap();
        held_assets.push(asset);
    }
    let (free, _, _) = file_with_thumbnail(&pool, &svc, org_id, owner, 20, 0, None).await;
    svc.trash_asset(&me, free).await.unwrap();

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(HoldingGuard(Arc::new(
            held_assets.iter().copied().collect(),
        ))))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);

    let events = Events::default();
    let _guard = events.install();
    let emptied = guarded.empty_trash(&me, 500, None).await.unwrap();
    drop(_guard);
    assert_eq!(emptied.purged_count, 1);
    assert_eq!(emptied.skipped_held_count, 2);
    assert_eq!(emptied.failed_count, 0);
    let held = held_empty_trash_events(&events);
    assert_eq!(held.len(), 2, "{held:?}");

    pool.close().await;
    db.finish().await;
}

/// Answers the first page holds read, then fails later page reads, as a guard whose
/// database read breaks mid-walk would. The one-asset holds checks inside each purge
/// always answer, so only the walk's own read fails.
struct FailAfterFirstGuard {
    calls: Arc<Mutex<usize>>,
}

impl LegalHoldGuard<PgConnection> for FailAfterFirstGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            if ids.len() == 1 {
                return Ok(Vec::new());
            }
            let mut calls = self.calls.lock().unwrap();
            *calls += 1;
            if *calls == 1 {
                Ok(Vec::new())
            } else {
                Err(StorageHookError {
                    hook: "fail-after-first",
                    message: "read failed".to_owned(),
                    is_retryable: false,
                })
            }
        })
    }
}

#[tokio::test]
async fn empty_trash_returns_a_partial_outcome_when_a_read_fails_after_purging() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);

    // More purgeable rows than one page reads, so the walk purges a full page
    // before the second page's holds read fails.
    let ids: Vec<Uuid> = (0..150).map(|_| Uuid::now_v7()).collect();
    let ages: Vec<i32> = (0..150).collect();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT u.id, $1, 'doc', 'ReadFail', $2, \
                now() - (u.age || ' minutes')::interval, \
                now() - (u.age || ' minutes')::interval + interval '30 days' \
         FROM unnest($3::uuid[], $4::int[]) AS u(id, age)",
    )
    .bind(org_id)
    .bind(owner)
    .bind(&ids)
    .bind(&ages)
    .execute(&pool)
    .await
    .unwrap();

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(FailAfterFirstGuard {
            calls: Arc::new(Mutex::new(0)),
        }))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let emptied = guarded.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(emptied.purged_count, 100, "the first page purged");
    assert_eq!(emptied.failed_count, 0);
    assert!(emptied.has_more, "the unread remainder is reported");
    assert_eq!(
        audit_count(&pool, org_id, "workspace.trash_emptied").await,
        1,
        "the partial outcome is still audited"
    );
    let purged: Option<String> = sqlx::query_scalar(
        "SELECT metadata->>'purgedCount' FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.trash_emptied'",
    )
    .bind(org_id)
    .fetch_optional(&pool)
    .await
    .unwrap();
    assert_eq!(purged.as_deref(), Some("100"));

    pool.close().await;
    db.finish().await;
}

/// Regression for the W4-49 flake: a sibling thread first dispatching the held
/// event while the recorder is installed must not silence the installing thread's
/// later walk. Run alone (`--exact`) it fails on the old thread-local capture.
#[tokio::test]
async fn held_events_record_even_when_a_sibling_thread_registers_the_callsite_first() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    async fn held_walk(
        pool: &PgPool,
        svc: &WorkspaceService,
        org_id: Uuid,
        owner: Uuid,
        me: &WorkspaceCaller,
    ) -> usize {
        let mut held_assets = Vec::new();
        for _ in 0..2 {
            let (asset, _, _) = file_with_thumbnail(pool, svc, org_id, owner, 10, 0, None).await;
            svc.trash_asset(me, asset).await.unwrap();
            held_assets.push(asset);
        }
        let hooks = WorkspaceHooks::builder()
            .with_legal_hold_guard(Arc::new(HoldingGuard(Arc::new(
                held_assets.iter().copied().collect(),
            ))))
            .build()
            .unwrap();
        let guarded = service(pool.clone(), hooks);
        let emptied = guarded.empty_trash(me, 500, None).await.unwrap();
        assert_eq!(emptied.skipped_held_count, 2);
        emptied.skipped_held_count
    }

    // The recorder, as the metric test installs it — installed BEFORE any walk in
    // this process has touched the held callsite.
    let events = Events::default();
    let _guard = events.install();

    // A sibling-style thread walks first: its first dispatch of the held event
    // registers the callsite from that thread, which has no recorder of its own.
    let db_name = db.db_name().to_owned();
    let hammer = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let url = std::env::var("TEST_DATABASE_URL").unwrap();
            let options = PgConnectOptions::from_str(&url).unwrap().database(&db_name);
            let hammer_pool = PgPoolOptions::new()
                .max_connections(10)
                .acquire_timeout(Duration::from_secs(3))
                .connect_with(options)
                .await
                .unwrap();
            let org = org(&hammer_pool).await;
            let owner = member(&hammer_pool, org, "owner", OrgRole::Owner).await;
            let svc = service(hammer_pool.clone(), plain_hooks());
            let me = owner_caller(owner, org);
            held_walk(&hammer_pool, &svc, org, owner, &me).await;
        });
    });
    hammer.join().unwrap();

    // The metric walk on this thread must still record its two held events.
    held_walk(&pool, &svc, org_id, owner, &me).await;
    drop(_guard);
    let held = held_empty_trash_events(&events);
    assert_eq!(held.len(), 2, "recorded held events: {held:?}");

    pool.close().await;
    db.finish().await;
}
