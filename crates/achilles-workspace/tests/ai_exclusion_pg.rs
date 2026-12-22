#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Per-file AI exclusion against PostgreSQL: the default flag, the PATCH rules (viewer
//! first, then trashed, then live org owner/admin under the lock), the audit row, and
//! preservation across duplicate, move, trash and restore beside the `spaceScope` marker.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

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
use achilles_workspace::assets::{CreateAssetInput, CreateGrant, GrantTarget, SpaceScope};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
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

fn service(pool: PgPool) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = WorkspaceHooks::builder()
        .with_storage_quota_bytes(1_000_000)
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
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'AI Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn person(pool: &PgPool, org: Uuid, role: OrgRole) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'AI Person', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@ai.test", user.simple());
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(&email)
    .bind(&email)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    write_org_tuples(pool, org, user, role).await;
    user
}

fn caller(user: Uuid, org: Uuid, role: OrgRole) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role,
        request_id: None,
    }
}

async fn email_of(pool: &PgPool, org: Uuid, user: Uuid) -> String {
    sqlx::query_scalar(
        "SELECT e.email FROM user_emails e \
         JOIN org_members m ON m.user_id = e.user_id AND m.org_id = $2 \
         WHERE e.user_id = $1 AND e.is_primary",
    )
    .bind(user)
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap()
}

fn code_of(err: &WorkspaceError) -> ErrorCode {
    match err {
        WorkspaceError::NotFound => ErrorCode::NotFound,
        WorkspaceError::PermissionDenied => ErrorCode::PermissionDenied,
        WorkspaceError::AssetTrashed => ErrorCode::AssetTrashed,
        other => panic!("unexpected error: {other:?}"),
    }
}

async fn flag_of(pool: &PgPool, org: Uuid, asset: Uuid) -> bool {
    sqlx::query_scalar("SELECT ai_excluded FROM workspace_assets WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(asset)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn audits(pool: &PgPool, org: Uuid, asset: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT metadata::text FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.asset_ai_exclusion_updated' \
           AND object_id = $2 ORDER BY id",
    )
    .bind(org)
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn grant(
    pool: &PgPool,
    svc: &WorkspaceService,
    who: &WorkspaceCaller,
    asset: Uuid,
    to: Uuid,
) {
    svc.create_grant(
        who,
        asset,
        CreateGrant {
            target: GrantTarget::Email(email_of(pool, who.org_id, to).await),
            role: AssetRole::Viewer,
            notify: false,
        },
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn toggle_default_audit_and_role_rules() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = person(&pool, org, OrgRole::Owner).await;
    let admin = person(&pool, org, OrgRole::Admin).await;
    let member = person(&pool, org, OrgRole::Member).await;
    let svc = service(pool.clone());
    let owner_caller = caller(owner, org, OrgRole::Owner);
    let admin_caller = caller(admin, org, OrgRole::Admin);

    let view = svc
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    assert!(!view.ai_excluded, "default is not excluded: {view:?}");
    assert_eq!(view.space_scope, SpaceScope::MyDrive);
    assert_eq!(audits(&pool, org, view.id).await.len(), 0);

    // An org admin with no viewer standing on another person's My Drive file reads 404:
    // there is no admin bypass around the viewer check.
    let err = svc
        .set_asset_ai_exclusion(&admin_caller, view.id, true)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "not_found", "{err:?}");

    // With viewer standing (a direct grant), the admin may toggle; the member may not.
    grant(&pool, &svc, &owner_caller, view.id, admin).await;
    grant(&pool, &svc, &owner_caller, view.id, member).await;
    let err = svc
        .set_asset_ai_exclusion(&caller(member, org, OrgRole::Member), view.id, true)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");

    let on = svc
        .set_asset_ai_exclusion(&admin_caller, view.id, true)
        .await
        .unwrap();
    assert!(on.ai_excluded);
    let rows = audits(&pool, org, view.id).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0].contains("\"from\": false"), "{}", rows[0]);
    assert!(rows[0].contains("\"to\": true"), "{}", rows[0]);

    // Idempotent: setting the same value writes no second audit row.
    let again = svc
        .set_asset_ai_exclusion(&admin_caller, view.id, true)
        .await
        .unwrap();
    assert!(again.ai_excluded);
    assert_eq!(audits(&pool, org, view.id).await.len(), 1);

    let off = svc
        .set_asset_ai_exclusion(&owner_caller, view.id, false)
        .await
        .unwrap();
    assert!(!off.ai_excluded);
    let rows = audits(&pool, org, view.id).await;
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert!(rows[1].contains("\"from\": true"), "{}", rows[1]);
    assert!(rows[1].contains("\"to\": false"), "{}", rows[1]);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn deactivated_admin_is_refused() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = person(&pool, org, OrgRole::Owner).await;
    let admin = person(&pool, org, OrgRole::Admin).await;
    let svc = service(pool.clone());
    let owner_caller = caller(owner, org, OrgRole::Owner);

    let view = svc
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    grant(&pool, &svc, &owner_caller, view.id, admin).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(admin)
        .execute(&pool)
        .await
        .unwrap();

    let err = svc
        .set_asset_ai_exclusion(&caller(admin, org, OrgRole::Admin), view.id, true)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");
    assert!(!flag_of(&pool, org, view.id).await);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn demoted_admin_waiting_on_the_lock_is_refused() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = person(&pool, org, OrgRole::Owner).await;
    let admin = person(&pool, org, OrgRole::Admin).await;
    let svc = service(pool.clone());
    let owner_caller = caller(owner, org, OrgRole::Owner);

    let view = svc
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    grant(&pool, &svc, &owner_caller, view.id, admin).await;

    // Hold the asset row lock, start the admin's update behind it, demote the admin,
    // then release: the role re-read under the lock must refuse the write.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR UPDATE")
        .bind(org)
        .bind(view.id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let waiting = svc.clone();
    let handle = tokio::spawn(async move {
        let admin_caller = caller(admin, org, OrgRole::Admin);
        waiting
            .set_asset_ai_exclusion(&admin_caller, view.id, true)
            .await
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    sqlx::query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(admin)
        .execute(&pool)
        .await
        .unwrap();
    tx.rollback().await.unwrap();

    let err = handle.await.unwrap().unwrap_err();
    assert_eq!(code_of(&err).as_str(), "permission_denied", "{err:?}");
    assert!(!flag_of(&pool, org, view.id).await);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn preserved_across_duplicate_move_trash_and_refused_while_trashed() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = person(&pool, org, OrgRole::Owner).await;
    let svc = service(pool.clone());
    let owner_caller = caller(owner, org, OrgRole::Owner);

    let view = svc
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    svc.set_asset_ai_exclusion(&owner_caller, view.id, true)
        .await
        .unwrap();

    // Duplicating an excluded file never bypasses the exclusion.
    let copy = svc
        .duplicate_asset(&owner_caller, view.id, None)
        .await
        .unwrap();
    assert!(copy.ai_excluded, "copy stays excluded: {copy:?}");
    assert!(flag_of(&pool, org, copy.id).await);

    // Move keeps the flag, in both directions.
    let space = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Company".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::View),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let moved = svc
        .move_asset(&owner_caller, view.id, Some(space.id))
        .await
        .unwrap();
    assert!(moved.ai_excluded, "{moved:?}");
    assert_eq!(moved.space_scope, SpaceScope::VisibleSpace);
    let back = svc.move_asset(&owner_caller, view.id, None).await.unwrap();
    assert!(back.ai_excluded, "{back:?}");
    assert_eq!(back.space_scope, SpaceScope::MyDrive);

    // Trash keeps the flag and refuses the mutation; restore keeps it too.
    let trashed = svc.trash_asset(&owner_caller, view.id).await.unwrap();
    assert!(trashed.ai_excluded, "{trashed:?}");
    let err = svc
        .set_asset_ai_exclusion(&owner_caller, view.id, false)
        .await
        .unwrap_err();
    assert_eq!(code_of(&err).as_str(), "asset_trashed", "{err:?}");
    let restored = svc.restore_asset(&owner_caller, view.id).await.unwrap();
    assert!(restored.ai_excluded, "{restored:?}");
    assert!(flag_of(&pool, org, view.id).await);

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn space_scope_marks_hidden_spaces_without_leaking_them() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org = org(&pool).await;
    let owner = person(&pool, org, OrgRole::Owner).await;
    let member = person(&pool, org, OrgRole::Member).await;
    let svc = service(pool.clone());
    let owner_caller = caller(owner, org, OrgRole::Owner);
    let member_caller = caller(member, org, OrgRole::Member);

    let space = svc
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Vault".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![member],
            },
        )
        .await
        .unwrap();
    // The member's own file in the Space, created while a member (default edit).
    let own = svc
        .create_asset(
            &member_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Own notes".to_owned(),
                space_id: Some(space.id),
            },
        )
        .await
        .unwrap();
    assert_eq!(own.space_scope, SpaceScope::VisibleSpace, "{own:?}");
    assert_eq!(own.space.as_ref().map(|s| s.name.as_str()), Some("Vault"));

    // The owner removes the member from the Space: the member's own file is now in a
    // Space they cannot view, so the marker says hidden and `space` stays empty.
    svc.remove_space_member(&owner_caller, space.id, member)
        .await
        .unwrap();
    let after = svc.get_asset(&member_caller, own.id).await.unwrap();
    assert_eq!(after.space_scope, SpaceScope::HiddenSpace, "{after:?}");
    assert_eq!(after.space, None);

    // A direct grant into the hidden Space reads the same way for the grantee.
    let granted = svc
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Granted notes".to_owned(),
                space_id: Some(space.id),
            },
        )
        .await
        .unwrap();
    grant(&pool, &svc, &owner_caller, granted.id, member).await;
    let view = svc.get_asset(&member_caller, granted.id).await.unwrap();
    assert_eq!(view.space_scope, SpaceScope::HiddenSpace, "{view:?}");
    assert_eq!(view.space, None);

    // The owner still sees the Space itself.
    let owners = svc.get_asset(&owner_caller, granted.id).await.unwrap();
    assert_eq!(owners.space_scope, SpaceScope::VisibleSpace, "{owners:?}");
    assert_eq!(owners.space.as_ref().map(|s| s.id), Some(space.id));

    pool.close().await;
    db.finish().await;
}
