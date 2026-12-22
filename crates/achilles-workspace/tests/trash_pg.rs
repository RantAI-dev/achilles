#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Trash and Restore against PostgreSQL: ref counts and org bytes under the strict live-wins
//! partition, restore into a deleted Space, who may trash, every blocked mutation, the Trash
//! list, and trash/restore/duplicate racing. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_core::error_codes::ErrorCode;
use achilles_crdt::CrdtDuplicateHook;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::assets::{CreateAssetInput, CreateGrant, GrantTarget};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::files::download::DownloadVariant;
use achilles_workspace::files::upload_target::UploadTargetRef;
use achilles_workspace::lists::{AssetListQuery, AssetSort, View};
use achilles_workspace::share_links::{CreateShareLink, LinkAudience};
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::storage::run_storage_reconcile_once;
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use uuid::Uuid;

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

fn service(pool: PgPool, quota_bytes: u64) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = WorkspaceHooks::builder()
        .with_storage_quota_bytes(quota_bytes)
        .with_reservation_releaser(Arc::new(
            achilles_workspace::storage::PgUploadReservationReleaser,
        ))
        .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap();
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
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Trash Org')")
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
         VALUES ($1, 'Trash Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@trash.test", user.simple());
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
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    write_org_tuples(pool, org, user, OrgRole::Member).await;
    user
}

/// An org owner with the org tuples of the role, as the invite path writes them: Space
/// creation is not open to a plain member.
async fn org_owner(pool: &PgPool, org: Uuid) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Trash Owner', 'test-hash', 'active')",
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
    write_org_tuples(pool, org, user, OrgRole::Owner).await;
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

async fn reservation(pool: &PgPool, org: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org)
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

/// A file asset of `owner` attached from a ready blob of `size`, plus a thumbnail of
/// `thumb_size` when positive. Returns `(asset_id, blob_id, thumbnail_blob_id)`.
async fn file_with_thumbnail(
    pool: &PgPool,
    svc: &WorkspaceService,
    org: Uuid,
    owner: Uuid,
    size: i64,
    thumb_size: i64,
    space_id: Option<Uuid>,
) -> (Uuid, Uuid, Option<Uuid>) {
    let who = caller(owner, org);
    let blob = ready_blob(pool, org, owner, size, "image/jpeg", Some("image/jpeg")).await;
    reservation(pool, org, blob, size).await;
    let view = svc.attach_file(&who, blob, None, space_id).await.unwrap();
    let thumb = if thumb_size > 0 {
        let t = ready_blob(
            pool,
            org,
            owner,
            thumb_size,
            "image/webp",
            Some("image/webp"),
        )
        .await;
        reservation(pool, org, t, thumb_size).await;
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

fn trash_query() -> AssetListQuery {
    AssetListQuery {
        view: View::Trash,
        space_id: None,
        q: None,
        kinds: Vec::new(),
        owner_id: None,
        sort: AssetSort::default(),
        limit: 50,
    }
}

fn code_of(err: &WorkspaceError) -> ErrorCode {
    match err {
        WorkspaceError::NotFound => ErrorCode::NotFound,
        WorkspaceError::PermissionDenied => ErrorCode::PermissionDenied,
        WorkspaceError::AssetTrashed => ErrorCode::AssetTrashed,
        WorkspaceError::Conflict(_) => ErrorCode::Conflict,
        other => panic!("unexpected error: {other:?}"),
    }
}

/// A racing call may lose to its rival (`asset_trashed`, `conflict`) but never fail otherwise:
/// a deadlock or a ledger invariant error fails the round.
fn assert_clean<T>(round: usize, what: &str, result: &Result<T, WorkspaceError>) {
    assert!(
        matches!(
            result,
            Ok(_) | Err(WorkspaceError::AssetTrashed | WorkspaceError::Conflict(_))
        ),
        "round {round}: {what} failed: {:?}",
        result.as_ref().err()
    );
}

async fn join<T>(handle: tokio::task::JoinHandle<T>) -> T {
    match handle.await {
        Ok(value) => value,
        Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
        Err(err) => panic!("task did not finish: {err}"),
    }
}

#[tokio::test]
async fn trash_then_restore_a_file_with_a_thumbnail_moves_refs_and_bytes_and_back() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let who = caller(owner, org);
    let (asset, blob, thumb) = file_with_thumbnail(&pool, &svc, org, owner, 200, 30, None).await;
    let thumb = thumb.unwrap();

    assert_eq!(refs(&pool, org, blob).await, Some((200, 1, 0)));
    assert_eq!(refs(&pool, org, thumb).await, Some((30, 1, 0)));
    assert_eq!(ledger(&pool, org).await, (230, 0, 0));

    let trashed = svc.trash_asset(&who, asset).await.unwrap();
    assert!(trashed.trashed_at.is_some(), "trashedAt set: {trashed:?}");
    assert!(trashed.purge_at.is_some(), "purgeAt set: {trashed:?}");
    assert_eq!(refs(&pool, org, blob).await, Some((200, 0, 1)));
    assert_eq!(refs(&pool, org, thumb).await, Some((30, 0, 1)));
    assert_eq!(ledger(&pool, org).await, (0, 230, 0));

    // Already trashed: 409 asset_trashed.
    let again = svc.trash_asset(&who, asset).await.unwrap_err();
    assert_eq!(code_of(&again).as_str(), "asset_trashed");
    assert_eq!(code_of(&again).status(), 409);

    let restored = svc.restore_asset(&who, asset).await.unwrap();
    assert_eq!(restored.trashed_at, None);
    assert_eq!(restored.purge_at, None);
    assert_eq!(refs(&pool, org, blob).await, Some((200, 1, 0)));
    assert_eq!(refs(&pool, org, thumb).await, Some((30, 1, 0)));
    assert_eq!(ledger(&pool, org).await, (230, 0, 0));

    // Not trashed: 409 conflict.
    let not_trashed = svc.restore_asset(&who, asset).await.unwrap_err();
    assert_eq!(code_of(&not_trashed).as_str(), "conflict");

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_blob_shared_with_a_live_duplicate_stays_active_until_both_are_trashed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let who = caller(owner, org);
    let (first, blob, _) = file_with_thumbnail(&pool, &svc, org, owner, 120, 0, None).await;
    assert_eq!(ledger(&pool, org).await, (120, 0, 0));

    // A live duplicate by the same owner sharing the blob: a second file asset whose only
    // version references the same blob, written by plain SQL like a duplicate hook would
    // after its ref delta. A file asset cannot be created empty through the service, so the
    // row and its owner tuples are written directly.
    let second = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, 'file', 'Copy', $3)",
    )
    .bind(second)
    .bind(org)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    let owner_subject =
        achilles_perm::Subject::new(achilles_perm::SubjectType::User, owner).unwrap();
    let tuples = achilles_workspace::tuples::asset_owner_tuples(org, second, &owner_subject, None);
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(
        &mut tx,
        OrgId::new(org).unwrap(),
        &AuditContext {
            actor: Actor::system(),
            request_id: None,
        },
        &tuples,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let version = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, is_pinned, created_by) \
         VALUES ($1, $2, $3, 1, $4, false, $5)",
    )
    .bind(version)
    .bind(org)
    .bind(second)
    .bind(blob)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = $3 WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(second)
    .bind(version)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_blob_refs SET live_ref_count = 2 WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .execute(&pool)
    .await
    .unwrap();

    svc.trash_asset(&who, first).await.unwrap();
    assert_eq!(refs(&pool, org, blob).await, Some((120, 1, 1)));
    assert_eq!(ledger(&pool, org).await, (120, 0, 0), "bytes stay active");

    svc.trash_asset(&who, second).await.unwrap();
    assert_eq!(refs(&pool, org, blob).await, Some((120, 0, 2)));
    assert_eq!(ledger(&pool, org).await, (0, 120, 0));

    svc.restore_asset(&who, first).await.unwrap();
    assert_eq!(refs(&pool, org, blob).await, Some((120, 1, 1)));
    assert_eq!(ledger(&pool, org).await, (120, 0, 0));

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn restore_into_a_deleted_space_falls_back_to_the_owners_my_drive() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = org_owner(&pool, org).await;
    let other = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let owner_caller = WorkspaceCaller {
        user_id: owner,
        org_id: org,
        role: OrgRole::Owner,
        request_id: None,
    };
    let space = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Doomed".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![other],
            },
        )
        .await
        .unwrap();
    let (asset, _, _) = file_with_thumbnail(&pool, &svc, org, owner, 90, 0, Some(space.id)).await;
    svc.trash_asset(&owner_caller, asset).await.unwrap();

    // Simulate the later Space deletion: the FK is NO ACTION while any deletion exists, so the
    // test drops the row with replication disabled, as a future delete would leave it.
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET session_replication_role = replica")
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_spaces WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(space.id)
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("SET session_replication_role = DEFAULT")
        .execute(&mut *conn)
        .await
        .unwrap();
    drop(conn);

    let restored = svc.restore_asset(&owner_caller, asset).await.unwrap();
    assert_eq!(restored.space, None, "falls back to My Drive: {restored:?}");
    assert_eq!(ledger(&pool, org).await, (90, 0, 0));

    // The owner can still open it; the old Space member cannot.
    svc.get_asset(&owner_caller, asset).await.unwrap();
    let old_member = svc.get_asset(&caller(other, org), asset).await;
    assert_eq!(code_of(&old_member.unwrap_err()).as_str(), "not_found");

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn who_may_trash_and_restore_follows_owner_or_space_manager() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = org_owner(&pool, org).await;
    let manager = member(&pool, org).await;
    let editor = member(&pool, org).await;
    let viewer = member(&pool, org).await;
    let outsider = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let owner_caller = WorkspaceCaller {
        user_id: owner,
        org_id: org,
        role: OrgRole::Owner,
        request_id: None,
    };
    // A view-only company Space: every org member views it, managers manage it.
    let space = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Rules".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::View),
                team_id: None,
                icon: None,
                manager_ids: vec![manager, owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let (asset, _, _) = file_with_thumbnail(&pool, &svc, org, owner, 50, 0, Some(space.id)).await;

    // A direct editor grant on the Space asset: an editor who can rename it, but who is
    // neither owner nor Space manager, still may not trash it.
    svc.create_grant(
        &owner_caller,
        asset,
        achilles_workspace::assets::CreateGrant {
            target: achilles_workspace::assets::GrantTarget::Email(
                editor_email(&pool, org, editor).await,
            ),
            role: AssetRole::Editor,
            notify: false,
        },
    )
    .await
    .unwrap();
    let err = svc
        .trash_asset(&caller(editor, org), asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");
    // Plain member viewer of the Space: 403 as well.
    let err = svc
        .trash_asset(&caller(viewer, org), asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");

    // Space manager (not the owner) trashes and restores.
    svc.trash_asset(&caller(manager, org), asset).await.unwrap();
    let err = svc
        .restore_asset(&caller(editor, org), asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");
    svc.restore_asset(&caller(manager, org), asset)
        .await
        .unwrap();

    // Outsider: an asset in a private Space they are not a member of reads as absent (404).
    let private = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Closed".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![viewer],
            },
        )
        .await
        .unwrap();
    let (closed_asset, _, _) =
        file_with_thumbnail(&pool, &svc, org, owner, 50, 0, Some(private.id)).await;
    let err = svc
        .trash_asset(&caller(outsider, org), closed_asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "not_found", "{err:?}");
    let err = svc
        .restore_asset(&caller(outsider, org), closed_asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "not_found", "{err:?}");

    // In My Drive only the owner trashes, even against a direct editor grant holder.
    let own = svc
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Mine".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    let granted = svc
        .create_grant(
            &owner_caller,
            own.id,
            achilles_workspace::assets::CreateGrant {
                target: achilles_workspace::assets::GrantTarget::Email(
                    editor_email(&pool, org, editor).await,
                ),
                role: AssetRole::Editor,
                notify: false,
            },
        )
        .await
        .unwrap();
    assert!(granted.created);
    let err = svc
        .trash_asset(&caller(editor, org), own.id)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");
    svc.trash_asset(&owner_caller, own.id).await.unwrap();

    pool.close().await;
    db.finish().await;
}

async fn editor_email(pool: &PgPool, org: Uuid, user: Uuid) -> String {
    let email: String = sqlx::query_scalar(
        "SELECT e.email FROM user_emails e \
         JOIN org_members m ON m.user_id = e.user_id AND m.org_id = $2 \
         WHERE e.user_id = $1 AND e.is_primary",
    )
    .bind(user)
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap();
    email
}

#[tokio::test]
async fn every_mutation_refuses_a_trashed_asset_with_asset_trashed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let who = caller(owner, org);
    let (asset, _, _) = file_with_thumbnail(&pool, &svc, org, owner, 200, 30, None).await;

    // A grant and a share link created before the trash, for the change/remove paths.
    let other = member(&pool, org).await;
    let grant = svc
        .create_grant(
            &who,
            asset,
            achilles_workspace::assets::CreateGrant {
                target: achilles_workspace::assets::GrantTarget::Email(
                    editor_email(&pool, org, other).await,
                ),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap()
        .grant;
    let link = svc
        .create_share_link(
            &who,
            asset,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
        .unwrap();
    let prep = svc.prepare_thumbnail(&who, asset).await.unwrap();

    svc.trash_asset(&who, asset).await.unwrap();

    let mut refused: Vec<(&str, WorkspaceError)> = Vec::new();
    refused.push((
        "rename",
        svc.rename_asset(&who, asset, "New".to_owned())
            .await
            .unwrap_err(),
    ));
    refused.push(("move", svc.move_asset(&who, asset, None).await.unwrap_err()));
    refused.push(("star", svc.star_asset(&who, asset).await.unwrap_err()));
    refused.push((
        "duplicate",
        svc.duplicate_asset(&who, asset, None).await.unwrap_err(),
    ));
    refused.push((
        "grant create",
        svc.create_grant(
            &who,
            asset,
            achilles_workspace::assets::CreateGrant {
                target: achilles_workspace::assets::GrantTarget::Email(
                    editor_email(&pool, org, other).await,
                ),
                role: AssetRole::Editor,
                notify: false,
            },
        )
        .await
        .unwrap_err(),
    ));
    refused.push((
        "grant change",
        svc.update_grant(&who, asset, grant.id, AssetRole::Editor)
            .await
            .unwrap_err(),
    ));
    refused.push((
        "share link create",
        svc.create_share_link(
            &who,
            asset,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
        .unwrap_err(),
    ));
    refused.push((
        "grant remove",
        svc.delete_grant(&who, asset, grant.id).await.unwrap_err(),
    ));
    refused.push((
        "grantee leaving",
        svc.delete_grant(&caller(other, org), asset, grant.id)
            .await
            .unwrap_err(),
    ));
    refused.push((
        "share link revoke",
        svc.revoke_share_link(&who, asset, link.link.id)
            .await
            .unwrap_err(),
    ));
    refused.push((
        "share link update",
        svc.update_share_link(
            &who,
            asset,
            link.link.id,
            achilles_workspace::share_links::UpdateShareLink {
                role: Some(AssetRole::Editor),
                expires_at: None,
            },
        )
        .await
        .unwrap_err(),
    ));
    // An upload aimed at the trashed asset itself: a Doc target, judged on a trashed Doc.
    let doc = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Trashed doc".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    svc.trash_asset(&who, doc.id).await.unwrap();
    refused.push((
        "upload target",
        svc.check_upload_target(&who, &UploadTargetRef::Asset(doc.id))
            .await
            .unwrap_err(),
    ));
    refused.push((
        "thumbnail prepare",
        svc.prepare_thumbnail(&who, asset).await.unwrap_err(),
    ));
    let thumb_blob = ready_blob(&pool, org, owner, 10, "image/webp", Some("image/webp")).await;
    refused.push((
        "thumbnail commit",
        svc.commit_thumbnail(&who, asset, prep.version_id, thumb_blob)
            .await
            .unwrap_err(),
    ));
    refused.push((
        "download",
        svc.resolve_viewer_download(&who, asset, DownloadVariant::File)
            .await
            .unwrap_err(),
    ));

    for (name, err) in refused {
        assert_eq!(
            code_of(&err).as_str(),
            "asset_trashed",
            "{name} answered {err:?}, expected 409 asset_trashed"
        );
    }

    // Reading the detail still works.
    let detail = svc.get_asset(&who, asset).await.unwrap();
    assert!(detail.trashed_at.is_some());

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_non_owner_creators_link_reads_live_while_its_space_asset_is_trashed() {
    use achilles_workspace::share_links::ShareLinkStatus;

    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = org_owner(&pool, org).await;
    let mira = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let owner_caller = WorkspaceCaller {
        user_id: owner,
        org_id: org,
        role: OrgRole::Owner,
        request_id: None,
    };
    // A private Space mira manages: she may share its assets though she does
    // not own them.
    let space = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Shared".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: vec![owner, mira],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let (asset, _, _) = file_with_thumbnail(&pool, &svc, org, owner, 120, 0, Some(space.id)).await;
    let mira_caller = caller(mira, org);
    let link = svc
        .create_share_link(
            &mira_caller,
            asset,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
        .unwrap();
    let listed_status = |svc: &WorkspaceService| {
        let svc = svc.clone();
        let owner_caller = owner_caller.clone();
        async move {
            let links = svc
                .list_share_links(&owner_caller, asset, 50, None)
                .await
                .unwrap();
            links
                .data
                .iter()
                .find(|row| row.id == link.link.id)
                .map(|row| row.status)
                .expect("the link is listed")
        }
    };

    assert_eq!(
        listed_status(&svc).await,
        ShareLinkStatus::Live,
        "live asset"
    );

    // Trash does not stop the link answering (it opens as not found), and its
    // standing is the creator's, not the asset's: mira is still an editor.
    svc.trash_asset(&owner_caller, asset).await.unwrap();
    assert_eq!(
        listed_status(&svc).await,
        ShareLinkStatus::Live,
        "trashed asset: the creator has not gone inactive"
    );

    svc.restore_asset(&owner_caller, asset).await.unwrap();
    assert_eq!(
        listed_status(&svc).await,
        ShareLinkStatus::Live,
        "restored asset"
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn trashed_view_offers_no_mutation_the_asset_refuses() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let who = caller(owner, org);
    let (asset, _, _) = file_with_thumbnail(&pool, &svc, org, owner, 120, 0, None).await;

    fn assert_no_actions(view: &achilles_workspace::assets::AssetView, where_: &str) {
        let access = &view.access;
        assert!(
            !access.can_rename && !access.can_move && !access.can_share && !access.can_duplicate,
            "{where_} offers actions a trashed asset refuses: {access:?}"
        );
    }

    fn assert_all_actions(view: &achilles_workspace::assets::AssetView, where_: &str) {
        let access = &view.access;
        assert!(
            access.can_rename && access.can_move && access.can_share && access.can_duplicate,
            "{where_} should offer its owner every action again: {access:?}"
        );
    }

    // Live, its owner holds every action flag.
    assert_all_actions(&svc.get_asset(&who, asset).await.unwrap(), "live detail");

    // Trashed, every flag for a refused mutation reads false: on the trash response,
    // on the detail read and on the Trash row alike.
    let trashed = svc.trash_asset(&who, asset).await.unwrap();
    assert_no_actions(&trashed, "trash response");
    assert_no_actions(&svc.get_asset(&who, asset).await.unwrap(), "trashed detail");
    let trash = svc.list_assets(&who, &trash_query(), None).await.unwrap();
    let row = trash
        .data
        .iter()
        .find(|row| row.id == asset)
        .expect("the trashed asset is listed in Trash");
    assert_no_actions(row, "trash row");

    // Restored, the owner holds every flag again.
    let restored = svc.restore_asset(&who, asset).await.unwrap();
    assert_all_actions(&restored, "restore response");
    assert_all_actions(
        &svc.get_asset(&who, asset).await.unwrap(),
        "restored detail",
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn trash_list_shows_only_restorable_trashed_newest_first_paged() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let outsider = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let who = caller(owner, org);
    let first = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "First trashed".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    let second = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Second trashed".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    let live = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Still live".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    svc.trash_asset(&who, first).await.unwrap();
    svc.trash_asset(&who, second).await.unwrap();
    // Make the order unambiguous regardless of clock granularity.
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now() - interval '2 hours', \
         purge_at = now() + interval '28 days' WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(first)
    .execute(&pool)
    .await
    .unwrap();

    let mut query = trash_query();
    query.limit = 1;
    let page1 = svc.list_assets(&who, &query, None).await.unwrap();
    assert_eq!(page1.data.len(), 1);
    assert_eq!(page1.data[0].id, second, "newest trashed first");
    assert!(page1.data[0].trashed_at.is_some());
    assert!(page1.data[0].purge_at.is_some());
    let cursor = page1.next_cursor.clone().expect("a second page exists");
    let page2 = svc.list_assets(&who, &query, Some(&cursor)).await.unwrap();
    assert_eq!(page2.data.len(), 1);
    assert_eq!(page2.data[0].id, first);
    assert_eq!(page2.next_cursor, None);
    assert!(page2.data.iter().all(|row| row.id != live));

    // Other views keep excluding trashed assets.
    let mine = svc
        .list_assets(
            &who,
            &AssetListQuery {
                view: View::MyDrive,
                ..trash_query()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(mine.data.len(), 1);
    assert_eq!(mine.data[0].id, live);

    // An outsider sees an empty Trash.
    let empty = svc
        .list_assets(&caller(outsider, org), &trash_query(), None)
        .await
        .unwrap();
    assert!(
        empty.data.is_empty(),
        "outsider trash list: {:?}",
        empty.data
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn trash_restore_and_duplicate_racing_never_drive_counts_negative_and_reconcile_agrees() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000);
    let who = caller(owner, org);
    let (asset, blob, thumb) = file_with_thumbnail(&pool, &svc, org, owner, 200, 30, None).await;
    let thumb = thumb.unwrap();

    for round in 0..20 {
        // Start each round live with the counts the ledger holds for a live asset.
        let view = svc.get_asset(&who, asset).await.unwrap();
        if view.trashed_at.is_some() {
            svc.restore_asset(&who, asset).await.unwrap();
        }
        let trash = {
            let svc = svc.clone();
            let who = who.clone();
            tokio::spawn(async move { svc.trash_asset(&who, asset).await })
        };
        let restore = {
            let svc = svc.clone();
            let who = who.clone();
            tokio::spawn(async move { svc.restore_asset(&who, asset).await })
        };
        let duplicate = {
            let svc = svc.clone();
            let who = who.clone();
            tokio::spawn(async move { svc.duplicate_asset(&who, asset, None).await })
        };
        assert_clean(round, "trash", &join(trash).await);
        assert_clean(round, "restore", &join(restore).await);
        let dup = join(duplicate).await;
        assert_clean(round, "duplicate", &dup);
        if let Ok(copy) = &dup {
            // A duplicate that landed is a live copy sharing both blobs; trash it so the
            // round's expectations stay about the original asset only.
            assert_clean(round, "trash copy", &svc.trash_asset(&who, copy.id).await);
        }
        for blob_id in [blob, thumb] {
            let (_, live, trashed_count) = refs(&pool, org, blob_id).await.unwrap();
            assert!(
                live >= 0 && trashed_count >= 0,
                "round {round}: negative refs"
            );
        }
        let (active, trashed_bytes, _) = ledger(&pool, org).await;
        assert!(
            active >= 0 && trashed_bytes >= 0,
            "round {round}: negative bytes"
        );
    }

    // Settle to live, then a reconcile pass must find no drift.
    let view = svc.get_asset(&who, asset).await.unwrap();
    if view.trashed_at.is_some() {
        svc.restore_asset(&who, asset).await.unwrap();
    }
    // Duplicates created along the way may be live or trashed; trash every other copy back
    // is unnecessary: reconcile judges the ledger against every version row as it stands.
    let before = ledger(&pool, org).await;
    run_storage_reconcile_once(&pool).await.unwrap();
    let after = ledger(&pool, org).await;
    assert_eq!(before, after, "reconcile corrected the ledger");

    pool.close().await;
    db.finish().await;
}

/// Deterministic lock-order proof for restore against the shape a Space delete will
/// have: a transaction holding the Space row `FOR NO KEY UPDATE` that then waits for
/// the org storage row, racing a restore of a Space asset. Restore locks the Space
/// row before the org storage row (the canonical order), so it waits on the Space
/// while the other transaction takes the storage row and commits: no deadlock. With
/// the order reversed, restore would hold the storage row while waiting for the
/// Space and the other transaction would wait for the storage row: `40P01` on one
/// side, every time. The raw transaction is only released onto the storage row once
/// the restore is seen waiting on the Space row lock in `pg_stat_activity`.
///
/// No code path takes a conflicting Space lock against restore today: Space mutations
/// lock the Space row `FOR NO KEY UPDATE` but never the org storage row, and Space
/// deletion does not exist yet. This test pre-proves the order that deletion must
/// follow.
#[tokio::test]
async fn restore_waits_on_the_space_row_before_the_org_storage_row() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = org_owner(&pool, org).await;
    let svc = service(pool.clone(), 10_000_000);
    let owner_caller = WorkspaceCaller {
        user_id: owner,
        org_id: org,
        role: OrgRole::Owner,
        request_id: None,
    };
    let space = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Raced".to_owned(),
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
    let (asset, _blob, _thumb) =
        file_with_thumbnail(&pool, &svc, org, owner, 200, 30, Some(space.id)).await;
    let space_id = space.id;

    for round in 0..5 {
        // (Re)trash so every round restores from Trash.
        let view = svc.get_asset(&owner_caller, asset).await.unwrap();
        if view.trashed_at.is_none() {
            svc.trash_asset(&owner_caller, asset).await.unwrap();
        }
        let space_locked = Arc::new(tokio::sync::Notify::new());
        let go = Arc::new(tokio::sync::Notify::new());
        let raw = {
            let pool = pool.clone();
            let space_locked = Arc::clone(&space_locked);
            let go = Arc::clone(&go);
            tokio::spawn(async move {
                let mut tx = pool.begin().await.map_err(|err| err.to_string())?;
                sqlx::query(
                    "SELECT id FROM workspace_spaces \
                     WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE",
                )
                .bind(org)
                .bind(space_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|err| err.to_string())?;
                space_locked.notify_one();
                go.notified().await;
                sqlx::query(
                    "INSERT INTO workspace_org_storage (org_id) VALUES ($1) \
                     ON CONFLICT (org_id) DO NOTHING",
                )
                .bind(org)
                .execute(&mut *tx)
                .await
                .map_err(|err| err.to_string())?;
                sqlx::query(
                    "SELECT org_id FROM workspace_org_storage \
                     WHERE org_id = $1 FOR UPDATE",
                )
                .bind(org)
                .fetch_one(&mut *tx)
                .await
                .map_err(|err| err.to_string())?;
                tx.commit().await.map_err(|err| err.to_string())?;
                Ok::<(), String>(())
            })
        };
        space_locked.notified().await;
        let restore = {
            let svc = svc.clone();
            let who = owner_caller.clone();
            tokio::spawn(async move { svc.restore_asset(&who, asset).await })
        };
        // Hold the raw transaction until the restore is seen waiting on a lock:
        // a tuple-lock wait surfaces in pg_stat_activity as a transactionid wait,
        // and only then is the lock-order race actually staged.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            assert!(
                !restore.is_finished(),
                "round {round}: restore finished before blocking on the Space row"
            );
            let blocked: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity \
                 WHERE wait_event_type = 'Lock' AND wait_event = 'transactionid' \
                   AND datname = current_database()",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            if blocked > 0 {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "round {round}: restore never blocked on the Space row"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        go.notify_one();
        let raw_result = join(raw).await;
        let restored = join(restore).await;
        assert!(
            raw_result.is_ok(),
            "round {round}: raw transaction failed (deadlock?): {raw_result:?}"
        );
        assert!(
            restored.is_ok(),
            "round {round}: restore failed (deadlock?): {restored:?}"
        );
        let view = svc.get_asset(&owner_caller, asset).await.unwrap();
        assert!(view.trashed_at.is_none(), "round {round}: asset restored");
    }

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn trashed_asset_share_lists_still_answer_their_readers() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = member(&pool, org).await;
    let grantee = member(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let who = caller(owner, org);
    let (asset, _, _) = file_with_thumbnail(&pool, &svc, org, owner, 120, 0, None).await;

    // The owner shares the live asset once each way.
    let grantee_email = format!("{}@trash.test", grantee.simple());
    let grant = svc
        .create_grant(
            &who,
            asset,
            CreateGrant {
                target: GrantTarget::Email(grantee_email),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap();
    assert!(grant.created, "the grant is new: {grant:?}");
    let link = svc
        .create_share_link(
            &who,
            asset,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
        .unwrap();

    // Live, the owner lists both rows.
    let grants = svc.list_grants(&who, asset, 50, None).await.unwrap();
    assert_eq!(grants.data.len(), 1);
    assert_eq!(grants.data[0].id, grant.grant.id);
    let links = svc.list_share_links(&who, asset, 50, None).await.unwrap();
    assert_eq!(links.data.len(), 1);
    assert_eq!(links.data[0].id, link.link.id);

    // The viewer grantee may view the asset but may not list its shares: 403 live.
    let viewer = caller(grantee, org);
    let live_grants = svc.list_grants(&viewer, asset, 50, None).await.unwrap_err();
    assert_eq!(code_of(&live_grants).as_str(), "permission_denied");
    assert_eq!(code_of(&live_grants).status(), 403);
    let live_links = svc
        .list_share_links(&viewer, asset, 50, None)
        .await
        .unwrap_err();
    assert_eq!(code_of(&live_links).as_str(), "permission_denied");

    svc.trash_asset(&who, asset).await.unwrap();

    // Trashed, the reads still answer their readers: each list returns its one row.
    let grants = svc.list_grants(&who, asset, 50, None).await.unwrap();
    assert_eq!(grants.data.len(), 1);
    assert_eq!(grants.data[0].id, grant.grant.id);
    let links = svc.list_share_links(&who, asset, 50, None).await.unwrap();
    assert_eq!(links.data.len(), 1);
    assert_eq!(links.data[0].id, link.link.id);

    // Trashed, the viewer still gets the live asset's refusal, not the rows.
    let trashed_grants = svc.list_grants(&viewer, asset, 50, None).await.unwrap_err();
    assert_eq!(code_of(&trashed_grants).as_str(), "permission_denied");
    assert_eq!(code_of(&trashed_grants).status(), 403);
    let trashed_links = svc
        .list_share_links(&viewer, asset, 50, None)
        .await
        .unwrap_err();
    assert_eq!(code_of(&trashed_links).as_str(), "permission_denied");
    assert_eq!(code_of(&trashed_links).status(), 403);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn trashing_writes_a_share_link_revoked_row_for_each_live_link_only() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = org_owner(&pool, org).await;
    let svc = service(pool.clone(), 1_000_000);
    let who = caller(owner, org);
    let (asset, _, _) = file_with_thumbnail(&pool, &svc, org, owner, 200, 30, None).await;

    let live = svc
        .create_share_link(
            &who,
            asset,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
        .unwrap();
    let dead = svc
        .create_share_link(
            &who,
            asset,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
        .unwrap();
    svc.revoke_share_link(&who, asset, dead.link.id)
        .await
        .unwrap();
    let expired = svc
        .create_share_link(
            &who,
            asset,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
        .unwrap();
    // Creation refuses a past expiry; backdate the row to make the link expired.
    sqlx::query(
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 day' WHERE id = $1",
    )
    .bind(expired.link.id)
    .execute(&pool)
    .await
    .unwrap();

    svc.trash_asset(&who, asset).await.unwrap();

    // One `share_link.revoked` row for the live link only, in the trash transaction: the
    // link's open tabs end at once, while the link itself stays live for a later restore.
    let rows: Vec<(Uuid, serde_json::Value, String)> = sqlx::query_as(
        "SELECT aggregate_id, payload, reason FROM ( \
             SELECT aggregate_id, payload, payload ->> 'reason' AS reason \
             FROM outbox_events WHERE org_id = $1 AND event_type = 'share_link.revoked' \
         ) rows WHERE payload ->> 'assetId' = $2 AND payload ->> 'reason' = 'asset_trashed'",
    )
    .bind(org)
    .bind(asset.to_string())
    .fetch_all(&pool)
    .await
    .unwrap();
    let targets: Vec<Uuid> = rows.iter().map(|(id, _, _)| *id).collect();
    assert_eq!(targets, vec![live.link.id], "rows: {rows:?}");
    assert_eq!(rows[0].2, "asset_trashed");
    assert!(!targets.contains(&dead.link.id));
    assert!(!targets.contains(&expired.link.id));

    // A restore leaves the live link working: it is still listed, not revoked.
    svc.restore_asset(&who, asset).await.unwrap();
    let links = svc.list_share_links(&who, asset, 50, None).await.unwrap();
    assert!(
        links.data.iter().any(|l| l.id == live.link.id),
        "live link after restore: {:?}",
        links.data
    );

    pool.close().await;
    db.finish().await;
}
