#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The Trash actions an asset view offers a Space editor and a Space manager who
//! do not own the asset (W4-49), asserted against the restore and delete-forever
//! calls those same people then make: what the view offers is exactly what the
//! server allows. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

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
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::assets::view::{AssetAccessRole, AssetView};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::spaces::{
    CreateSpace, DefaultAccess, Space, SpaceAccessRole, SpaceVisibility,
};
use achilles_workspace::storage::PgUploadReservationReleaser;
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use sqlx::postgres::PgConnectOptions;
use sqlx::postgres::PgPoolOptions;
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
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Flags Org')")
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
         VALUES ($1, 'Flags Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@flags.test", user.simple());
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

fn caller(user: Uuid, org_id: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id,
        role: OrgRole::Member,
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

/// Whether the views offer this caller Restore and Delete forever on a trashed
/// asset, derived exactly as the Drive UI derives them (`mayRestoreAsset` in
/// `driveTypes.ts`): the asset view names the owner by role, and the Space view
/// names managers by `can_manage`. Both Trash moves share the one rule.
fn trash_actions_offered(view: &AssetView, space: &Space) -> bool {
    view.trashed_at.is_some()
        && (view.access.role == AssetAccessRole::Owner || space.access.can_manage)
}

struct Fixture {
    db: TestDb,
    pool: PgPool,
    svc: WorkspaceService,
    owner: WorkspaceCaller,
    space_id: Uuid,
    asset: Uuid,
}

#[tokio::test]
async fn a_space_editor_who_does_not_own_the_asset_is_offered_no_trash_action_and_may_take_none() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let editor = member(&pool, org_id, OrgRole::Member).await;
    let f = fixture(db, pool, org_id, vec![]).await;

    let editor_caller = caller(editor, org_id);
    let view = f.svc.get_asset(&editor_caller, f.asset).await.unwrap();
    let space = f.svc.get_space(&editor_caller, f.space_id).await.unwrap();

    // The view the editor gets: a trashed Space asset the editor edits but does not own,
    // with no mutation flag offered and no manage standing on the Space.
    assert_eq!(view.access.role, AssetAccessRole::Editor);
    assert!(view.trashed_at.is_some());
    assert!(
        !view.access.can_rename
            && !view.access.can_move
            && !view.access.can_share
            && !view.access.can_duplicate,
        "a trashed asset offers no refused mutation: {:?}",
        view.access
    );
    assert_eq!(space.access.role, SpaceAccessRole::Editor);
    assert!(!space.access.can_manage);

    // Offered nothing, and the server allows nothing: restore and delete forever
    // both refuse, and the asset stays in Trash.
    assert!(!trash_actions_offered(&view, &space));
    let err = f
        .svc
        .restore_asset(&editor_caller, f.asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");
    let err = f
        .svc
        .purge_asset(&editor_caller, f.asset)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");
    let after = f.svc.get_asset(&editor_caller, f.asset).await.unwrap();
    assert!(
        after.trashed_at.is_some(),
        "the refused calls left it trashed"
    );

    f.pool.close().await;
    f.db.finish().await;
}

#[tokio::test]
async fn a_space_manager_who_does_not_own_the_asset_is_offered_both_trash_actions_and_may_take_each()
 {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let manager = member(&pool, org_id, OrgRole::Member).await;
    let f = fixture(db, pool, org_id, vec![manager]).await;

    let manager_caller = caller(manager, org_id);
    let view = f.svc.get_asset(&manager_caller, f.asset).await.unwrap();
    let space = f.svc.get_space(&manager_caller, f.space_id).await.unwrap();

    // The view the manager gets: a trashed Space asset the manager does not own, no
    // mutation flag offered while it sits in Trash, but manage standing.
    assert_ne!(view.access.role, AssetAccessRole::Owner);
    assert!(view.trashed_at.is_some());
    assert!(
        !view.access.can_rename
            && !view.access.can_move
            && !view.access.can_share
            && !view.access.can_duplicate,
        "a trashed asset offers no refused mutation: {:?}",
        view.access
    );
    assert_eq!(space.access.role, SpaceAccessRole::Manager);
    assert!(space.access.can_manage);

    // Offered both actions, and the server allows both: restore works, and
    // once trashed again delete forever works.
    assert!(trash_actions_offered(&view, &space));
    let restored = f.svc.restore_asset(&manager_caller, f.asset).await.unwrap();
    assert_eq!(restored.trashed_at, None, "the manager's restore landed");
    f.svc.trash_asset(&manager_caller, f.asset).await.unwrap();
    f.svc.purge_asset(&manager_caller, f.asset).await.unwrap();
    let err = f.svc.get_asset(&f.owner, f.asset).await.unwrap_err();
    assert_eq!(code_of(&err).as_str(), "not_found", "{err:?}");

    f.pool.close().await;
    f.db.finish().await;
}

/// Builds the Space and the owner's trashed asset in it, against the test's
/// database and org, so the editor or manager under test (already a member)
/// exists before the Space names its managers. The owner always manages too.
async fn fixture(db: TestDb, pool: PgPool, org_id: Uuid, managers: Vec<Uuid>) -> Fixture {
    let owner = member(&pool, org_id, OrgRole::Owner).await;
    let owner_caller = WorkspaceCaller {
        user_id: owner,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let svc = service(pool.clone());
    let space = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Flags Space".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: [managers, vec![owner]].concat(),
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let asset = svc
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Owned doc".to_owned(),
                space_id: Some(space.id),
            },
        )
        .await
        .unwrap()
        .id;
    svc.trash_asset(&owner_caller, asset).await.unwrap();
    Fixture {
        db,
        pool,
        svc,
        owner: owner_caller,
        space_id: space.id,
        asset,
    }
}
