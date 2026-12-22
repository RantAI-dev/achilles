#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A guest who edits a Space may duplicate someone else's asset there, but the copy stays
//! in the Space: `access.canMove` is false, moving it to My Drive or another Space is
//! `403 permission_denied`, and once the guest loses the Space the copy is unreachable
//! (`404 not_found` on read, duplicate and the Space list, absent from Starred). A member
//! demoted to guest keeps no `canDuplicate` on an own asset in a Space they can no longer
//! open, matching the duplicate request's 404. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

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
use achilles_workspace::assets::{AssetRole, CreateAssetInput, GrantSubject, set_principal_role};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::lists::{AssetListQuery, AssetSort, View};
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::storage::PgUploadReservationReleaser;
use achilles_workspace::{WorkspaceContext, WorkspaceHooks, WorkspaceService};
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

fn service(pool: PgPool) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = WorkspaceHooks::builder()
        .with_storage_quota_bytes(1_000_000)
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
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
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Guest Move Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn member(pool: &PgPool, org_id: Uuid, role: OrgRole) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Guest Move Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@guestmove.test", user.simple());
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
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    write_org_tuples(pool, org_id, user, role).await;
    user
}

fn caller(user: Uuid, org_id: Uuid, role: OrgRole) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id,
        role,
        request_id: None,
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

fn query(view: View, space_id: Option<Uuid>) -> AssetListQuery {
    AssetListQuery {
        view,
        space_id,
        q: None,
        kinds: Vec::new(),
        owner_id: None,
        sort: AssetSort::default(),
        limit: 50,
    }
}

/// Direct viewer and editor tuples for the guest subject on one Space, as the HTTP
/// contract fixtures write them behind the API.
async fn grant_guest_space(pool: &PgPool, org_id: Uuid, space_id: Uuid, guest: Uuid) {
    for relation in ["viewer", "editor"] {
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
             VALUES ($1, $2, 'space', $3, $4, 'guest', $5, NULL)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(space_id)
        .bind(relation)
        .bind(guest)
        .execute(pool)
        .await
        .unwrap();
    }
}

/// One direct grant on an asset for the guest subject, through the one grant writer.
async fn grant_guest_asset(
    pool: &PgPool,
    owner: &WorkspaceCaller,
    asset: Uuid,
    guest_id: Uuid,
    role: AssetRole,
) {
    let perm = PgPermissionService::new(pool.clone());
    let hooks = WorkspaceHooks::default();
    let ctx = WorkspaceContext::new(owner, &perm, &hooks);
    let mut tx = pool.begin().await.unwrap();
    set_principal_role(
        &mut tx,
        &ctx,
        asset,
        GrantSubject::Guest(guest_id),
        Some(role),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn drop_guest_space_relation(
    pool: &PgPool,
    org_id: Uuid,
    space_id: Uuid,
    guest: Uuid,
    relation: &str,
) {
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 AND relation = $3 \
           AND subject_type = 'guest' AND subject_id = $4",
    )
    .bind(org_id)
    .bind(space_id)
    .bind(relation)
    .bind(guest)
    .execute(pool)
    .await
    .unwrap();
}

async fn revoke_guest_space(pool: &PgPool, org_id: Uuid, space_id: Uuid, guest: Uuid) {
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
           AND subject_type = 'guest' AND subject_id = $3",
    )
    .bind(org_id)
    .bind(space_id)
    .bind(guest)
    .execute(pool)
    .await
    .unwrap();
}

async fn company_space(
    svc: &WorkspaceService,
    owner: &WorkspaceCaller,
    name: &str,
    default_access: DefaultAccess,
) -> Uuid {
    svc.create_space(
        owner,
        CreateSpace {
            name: name.to_owned(),
            description: None,
            visibility: SpaceVisibility::Company,
            default_access: Some(default_access),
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

async fn doc(
    svc: &WorkspaceService,
    who: &WorkspaceCaller,
    title: &str,
    space_id: Option<Uuid>,
) -> Uuid {
    svc.create_asset(
        who,
        CreateAssetInput {
            kind: AssetKind::Doc,
            title: title.to_owned(),
            space_id,
        },
    )
    .await
    .unwrap()
    .id
}

#[tokio::test]
async fn a_guest_copy_in_a_space_cannot_move_out_and_dies_with_space_access() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let svc = service(pool.clone());
    let owner_id = member(&pool, org_id, OrgRole::Owner).await;
    let guest_id = member(&pool, org_id, OrgRole::Guest).await;
    let owner = caller(owner_id, org_id, OrgRole::Owner);
    let guest = caller(guest_id, org_id, OrgRole::Guest);

    let space_id = company_space(&svc, &owner, "Shared", DefaultAccess::View).await;
    let other_space = company_space(&svc, &owner, "Elsewhere", DefaultAccess::View).await;
    grant_guest_space(&pool, org_id, space_id, guest_id).await;
    grant_guest_space(&pool, org_id, other_space, guest_id).await;

    let source = doc(&svc, &owner, "Source", Some(space_id)).await;
    let copy = svc.duplicate_asset(&guest, source, None).await.unwrap();
    assert_eq!(
        copy.space.as_ref().map(|space| space.id),
        Some(space_id),
        "an editing guest's copy lands in the Space"
    );
    assert_eq!(copy.owner_id, guest_id, "the guest owns the copy");
    assert!(
        copy.access.can_duplicate,
        "duplicating into the Space stays allowed: {:?}",
        copy.access
    );
    assert!(
        !copy.access.can_move,
        "a guest-owned copy in a Space offers no move: {:?}",
        copy.access
    );
    svc.star_asset(&guest, copy.id).await.unwrap();

    let err = svc.move_asset(&guest, copy.id, None).await.unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "permission_denied",
        "moving the copy to My Drive is refused: {err:?}"
    );
    let err = svc
        .move_asset(&guest, copy.id, Some(other_space))
        .await
        .unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "permission_denied",
        "moving the copy to another Space is refused: {err:?}"
    );
    let still = svc.get_asset(&owner, copy.id).await.unwrap();
    assert_eq!(
        still.space.as_ref().map(|space| space.id),
        Some(space_id),
        "the refused moves left the copy in its Space"
    );

    // Regressions: a guest still moves their own My Drive asset into a Space they edit,
    // and a non-guest owner still moves a Space asset back to My Drive.
    let mine = doc(&svc, &guest, "Mine", None).await;
    let mine_view = svc.get_asset(&guest, mine).await.unwrap();
    assert!(
        mine_view.access.can_move,
        "a guest's own My Drive asset still offers a move: {:?}",
        mine_view.access
    );
    let moved_in = svc.move_asset(&guest, mine, Some(space_id)).await.unwrap();
    assert_eq!(
        moved_in.space.as_ref().map(|space| space.id),
        Some(space_id)
    );
    let owners_doc = doc(&svc, &owner, "Owner doc", Some(space_id)).await;
    let moved_out = svc.move_asset(&owner, owners_doc, None).await.unwrap();
    assert!(moved_out.space.is_none(), "a member owner still moves out");

    revoke_guest_space(&pool, org_id, space_id, guest_id).await;
    revoke_guest_space(&pool, org_id, other_space, guest_id).await;

    let err = svc.get_asset(&guest, copy.id).await.unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "not_found",
        "the copy is unreadable once the guest loses the Space: {err:?}"
    );
    let err = svc
        .duplicate_asset(&guest, copy.id, None)
        .await
        .unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "not_found",
        "the copy cannot be duplicated once the guest loses the Space: {err:?}"
    );
    let err = svc
        .list_assets(&guest, &query(View::Space, Some(space_id)), None)
        .await
        .unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "not_found",
        "the Space list is refused once the guest loses the Space: {err:?}"
    );
    let starred = svc
        .list_assets(&guest, &query(View::Starred, None), None)
        .await
        .unwrap();
    assert!(
        !starred.data.iter().any(|view| view.id == copy.id),
        "the copy leaves Starred with Space access: {:?}",
        starred.data.iter().map(|view| view.id).collect::<Vec<_>>()
    );
    let mine_drive = svc
        .list_assets(&guest, &query(View::MyDrive, None), None)
        .await
        .unwrap();
    assert!(
        !mine_drive.data.iter().any(|view| view.id == copy.id),
        "the copy never lands in My Drive"
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_member_turned_guest_sees_no_duplicate_on_an_own_asset_in_a_closed_space() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let svc = service(pool.clone());
    let owner_id = member(&pool, org_id, OrgRole::Owner).await;
    let person_id = member(&pool, org_id, OrgRole::Member).await;
    let owner = caller(owner_id, org_id, OrgRole::Owner);
    let member_caller = caller(person_id, org_id, OrgRole::Member);

    let space_id = company_space(&svc, &owner, "Closed", DefaultAccess::Edit).await;
    let asset_id = doc(&svc, &member_caller, "Mine in space", Some(space_id)).await;
    svc.star_asset(&member_caller, asset_id).await.unwrap();
    let before = svc.get_asset(&member_caller, asset_id).await.unwrap();
    assert!(
        before.access.can_duplicate,
        "the member duplicates their own asset: {:?}",
        before.access
    );

    // Demote member to guest: the org role and its org tuples change, the asset's owner
    // tuples still name the old `user` subject, and the guest subject never matched them.
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(person_id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'org' AND subject_type = 'user' AND subject_id = $2",
    )
    .bind(org_id)
    .bind(person_id)
    .execute(&pool)
    .await
    .unwrap();
    let guest = caller(person_id, org_id, OrgRole::Guest);

    let starred = svc
        .list_assets(&guest, &query(View::Starred, None), None)
        .await
        .unwrap();
    for view in starred.data.iter().filter(|view| view.id == asset_id) {
        assert!(
            !view.access.can_duplicate,
            "no offered duplicate the request would refuse: {:?}",
            view.access
        );
    }
    assert!(
        !starred.data.iter().any(|view| view.id == asset_id),
        "the closed Space asset leaves Starred for the demoted guest"
    );
    let err = svc.get_asset(&guest, asset_id).await.unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "not_found",
        "the demoted guest cannot open the Space asset: {err:?}"
    );
    let err = svc
        .duplicate_asset(&guest, asset_id, None)
        .await
        .unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "not_found",
        "the duplicate request agrees with the view: {err:?}"
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_viewer_only_guest_owner_cannot_duplicate_a_space_asset_into_my_drive() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let svc = service(pool.clone());
    let owner_id = member(&pool, org_id, OrgRole::Owner).await;
    let guest_id = member(&pool, org_id, OrgRole::Guest).await;
    let owner = caller(owner_id, org_id, OrgRole::Owner);
    let guest = caller(guest_id, org_id, OrgRole::Guest);

    let space_id = company_space(&svc, &owner, "Shared", DefaultAccess::View).await;
    grant_guest_space(&pool, org_id, space_id, guest_id).await;
    let owned = doc(&svc, &guest, "Guest owned", Some(space_id)).await;
    // Downgrade the guest to viewer-only on the Space: owning the asset is not enough
    // to copy it out, because the copy would land in My Drive.
    drop_guest_space_relation(&pool, org_id, space_id, guest_id, "editor").await;

    let view = svc.get_asset(&guest, owned).await.unwrap();
    assert!(
        !view.access.can_duplicate,
        "a viewer-only guest owner offers no duplicate: {:?}",
        view.access
    );
    assert!(
        !view.access.can_move,
        "a viewer-only guest owner offers no move: {:?}",
        view.access
    );
    let before = svc
        .list_assets(&guest, &query(View::MyDrive, None), None)
        .await
        .unwrap();
    let err = svc.duplicate_asset(&guest, owned, None).await.unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "permission_denied",
        "duplicating a Space asset into My Drive is refused even for its owner: {err:?}"
    );
    let after = svc
        .list_assets(&guest, &query(View::MyDrive, None), None)
        .await
        .unwrap();
    assert_eq!(
        after.data.len(),
        before.data.len(),
        "no copy landed in My Drive"
    );
    // A direct viewer grant on someone else's Space asset does not rescue it either:
    // the guest is viewer-only on the Space, so the copy would land in My Drive.
    let owners = doc(&svc, &owner, "Owner in space", Some(space_id)).await;
    grant_guest_asset(&pool, &owner, owners, guest_id, AssetRole::Viewer).await;
    let granted_view = svc.get_asset(&guest, owners).await.unwrap();
    assert!(
        !granted_view.access.can_duplicate,
        "a granted viewer-only guest offers no duplicate: {:?}",
        granted_view.access
    );
    let err = svc.duplicate_asset(&guest, owners, None).await.unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "permission_denied",
        "a direct grant never puts a guest copy in the Space: {err:?}"
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_revoked_guest_copy_stays_in_the_space_trash() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let svc = service(pool.clone());
    let owner_id = member(&pool, org_id, OrgRole::Owner).await;
    let guest_id = member(&pool, org_id, OrgRole::Guest).await;
    let owner = caller(owner_id, org_id, OrgRole::Owner);
    let guest = caller(guest_id, org_id, OrgRole::Guest);

    let space_id = company_space(&svc, &owner, "Shared", DefaultAccess::View).await;
    grant_guest_space(&pool, org_id, space_id, guest_id).await;
    let source = doc(&svc, &owner, "Source", Some(space_id)).await;
    let copy = svc.duplicate_asset(&guest, source, None).await.unwrap();
    svc.trash_asset(&guest, copy.id).await.unwrap();
    let listed = svc
        .list_assets(&guest, &query(View::Trash, None), None)
        .await
        .unwrap();
    assert!(
        listed.data.iter().any(|view| view.id == copy.id),
        "the guest sees their copy in Trash while they hold the Space"
    );

    revoke_guest_space(&pool, org_id, space_id, guest_id).await;

    let listed = svc
        .list_assets(&guest, &query(View::Trash, None), None)
        .await
        .unwrap();
    assert!(
        !listed.data.iter().any(|view| view.id == copy.id),
        "the revoked guest copy leaves the Trash list"
    );
    let outcome = svc.empty_trash(&guest, 500, None).await.unwrap();
    assert_eq!(
        outcome.purged_count, 0,
        "Empty Trash purges nothing for the revoked guest: {outcome:?}"
    );
    assert_eq!(
        outcome.skipped_refused_count, 0,
        "the revoked copy is not even examined by the walk: {outcome:?}"
    );
    assert_eq!(
        outcome.skipped_held_count, 0,
        "the revoked copy never reaches the holds read: {outcome:?}"
    );
    assert_eq!(
        outcome.failed_count, 0,
        "no failed purge attempt for the revoked guest: {outcome:?}"
    );
    assert!(
        !outcome.has_more,
        "nothing remains for the revoked guest: {outcome:?}"
    );
    let kept = svc.get_asset(&owner, copy.id).await.unwrap();
    assert!(
        kept.trashed_at.is_some(),
        "the copy stays trashed for the Space managers"
    );
    assert_eq!(
        kept.space.as_ref().map(|space| space.id),
        Some(space_id),
        "the copy stays in its Space"
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_guests_trash_lists_only_their_own_assets() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let svc = service(pool.clone());
    let owner_id = member(&pool, org_id, OrgRole::Owner).await;
    let guest_id = member(&pool, org_id, OrgRole::Guest).await;
    let owner = caller(owner_id, org_id, OrgRole::Owner);
    let guest = caller(guest_id, org_id, OrgRole::Guest);

    let space_id = company_space(&svc, &owner, "Shared", DefaultAccess::View).await;
    grant_guest_space(&pool, org_id, space_id, guest_id).await;
    // Someone else's trashed asset in a Space the guest views.
    let others = doc(&svc, &owner, "Others trashed", Some(space_id)).await;
    svc.trash_asset(&owner, others).await.unwrap();
    // Someone else's trashed My Drive asset carrying a direct grant to the guest.
    let granted = doc(&svc, &owner, "Granted trashed", None).await;
    grant_guest_asset(&pool, &owner, granted, guest_id, AssetRole::Viewer).await;
    svc.trash_asset(&owner, granted).await.unwrap();
    // The guest's own trashed asset.
    let mine = doc(&svc, &guest, "Mine trashed", None).await;
    svc.trash_asset(&guest, mine).await.unwrap();

    let listed = svc
        .list_assets(&guest, &query(View::Trash, None), None)
        .await
        .unwrap();
    let ids: Vec<Uuid> = listed.data.iter().map(|view| view.id).collect();
    assert!(
        ids.contains(&mine),
        "the guest's own trashed asset lists: {ids:?}"
    );
    assert!(
        !ids.contains(&others),
        "another owner's Space trashed asset never lists for the guest: {ids:?}"
    );
    assert!(
        !ids.contains(&granted),
        "a granted trashed asset owned by someone else never lists for the guest: {ids:?}"
    );

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_guest_restore_of_an_orphaned_space_asset_is_refused() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let svc = service(pool.clone());
    let owner_id = member(&pool, org_id, OrgRole::Owner).await;
    let guest_id = member(&pool, org_id, OrgRole::Guest).await;
    let owner = caller(owner_id, org_id, OrgRole::Owner);
    let guest = caller(guest_id, org_id, OrgRole::Guest);

    let space_id = company_space(&svc, &owner, "Shared", DefaultAccess::View).await;
    grant_guest_space(&pool, org_id, space_id, guest_id).await;
    let source = doc(&svc, &owner, "Source", Some(space_id)).await;
    let copy = svc.duplicate_asset(&guest, source, None).await.unwrap();
    svc.trash_asset(&guest, copy.id).await.unwrap();
    // A direct viewer grant keeps the guest's viewer standing on the copy (inserted
    // beside the tuples, as a grant written while someone else owned the asset would be).
    sqlx::query(
        "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, subject_id, role, granted_by) \
         VALUES ($1, $2, $3, 'guest', $4, 'viewer', $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(copy.id)
    .bind(guest_id)
    .bind(owner_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
         VALUES ($1, $2, 'asset', $3, 'viewer', 'guest', $4, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(copy.id)
    .bind(guest_id)
    .execute(&pool)
    .await
    .unwrap();
    // Orphan the copy: its Space row is gone, a state the FK otherwise forbids.
    let orphan = Uuid::now_v7();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL session_replication_role = 'replica'")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE workspace_assets SET space_id = $1 WHERE org_id = $2 AND id = $3")
        .bind(orphan)
        .bind(org_id)
        .bind(copy.id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let err = svc.restore_asset(&guest, copy.id).await.unwrap_err();
    assert_eq!(
        code_of(&err).as_str(),
        "permission_denied",
        "a guest orphan restore is refused, never relocated to My Drive: {err:?}"
    );
    let row: (Option<Uuid>, Option<String>) = sqlx::query_as(
        "SELECT space_id, to_char(trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM workspace_assets WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(copy.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(row.0, Some(orphan), "the copy was not relocated");
    assert!(row.1.is_some(), "the copy stays trashed");

    pool.close().await;
    db.finish().await;
}
