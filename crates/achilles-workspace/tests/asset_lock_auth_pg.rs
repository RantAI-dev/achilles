#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Asset mutations judge authorization again under the asset row lock: a grant
//! downgraded or revoked while rename or duplicate waits for the row refuses the
//! request, writing and auditing nothing. A member demoted to guest keeps no
//! `canDuplicate` on a pre-demotion My Drive asset, matching the duplicate
//! request's 404, while a guest-created My Drive asset still duplicates.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "asset_lock_auth_pg/live_standing.rs"]
mod live_standing;

#[path = "asset_lock_auth_pg/team_space.rs"]
mod team_space;

#[path = "asset_lock_auth_pg/version_write.rs"]
mod version_write;

use std::future::Future;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtDuplicateHook;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::assets::{
    AssetRole, CreateAssetInput, GrantSubject, SpaceScope, set_principal_role,
};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::lists::{AssetListQuery, AssetSort, View};
use achilles_workspace::spaces::{CreateSpace, SpaceVisibility};
use achilles_workspace::storage::PgUploadReservationReleaser;
use achilles_workspace::{WorkspaceContext, WorkspaceError, WorkspaceHooks, WorkspaceService};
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

struct Env {
    db: TestDb,
    pool: PgPool,
    org: Uuid,
    ws: WorkspaceService,
}

impl Env {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let pool = server_pool(&db).await;
        let org = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Asset Lock Org')")
            .bind(org)
            .execute(&pool)
            .await
            .unwrap();
        let ws = service(pool.clone());
        Self { db, pool, org, ws }
    }

    async fn person(&self, role: OrgRole) -> Uuid {
        let user = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, 'Asset Lock User', 'test-hash', 'active')",
        )
        .bind(user)
        .execute(&self.pool)
        .await
        .unwrap();
        let email = format!("{}@assetlock.test", user.simple());
        sqlx::query(
            "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
             VALUES ($1, $2, $3, $4, true)",
        )
        .bind(Uuid::now_v7())
        .bind(user)
        .bind(&email)
        .bind(achilles_auth::email::normalize(&email))
        .execute(&self.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(self.org)
            .bind(user)
            .bind(role.as_str())
            .execute(&self.pool)
            .await
            .unwrap();
        write_org_tuples(&self.pool, self.org, user, role).await;
        user
    }

    fn caller(&self, user: Uuid, role: OrgRole) -> WorkspaceCaller {
        WorkspaceCaller {
            user_id: user,
            org_id: self.org,
            role,
            request_id: None,
        }
    }

    async fn my_drive_doc(&self, who: &WorkspaceCaller, title: &str) -> Uuid {
        self.ws
            .create_asset(
                who,
                CreateAssetInput {
                    kind: AssetKind::Doc,
                    title: title.to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap()
            .id
    }

    /// One direct grant for a `user` subject on an asset, through the one grant writer.
    async fn grant_user(&self, owner: &WorkspaceCaller, asset: Uuid, user: Uuid, role: AssetRole) {
        let perm = PgPermissionService::new(self.pool.clone());
        let hooks = WorkspaceHooks::default();
        let ctx = WorkspaceContext::new(owner, &perm, &hooks);
        let mut tx = self.pool.begin().await.unwrap();
        set_principal_role(&mut tx, &ctx, asset, GrantSubject::User(user), Some(role))
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    async fn finish(self) {
        self.pool.close().await;
        self.db.finish().await;
    }
}

/// Locks the asset row in a transaction the caller commits when the staged
/// interleaving is complete.
async fn hold_asset_lock(
    pool: &PgPool,
    org: Uuid,
    asset_id: Uuid,
) -> sqlx::Transaction<'_, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR UPDATE")
        .bind(org)
        .bind(asset_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx
}

/// Waits until `count` other backends are blocked on a lock: the spawned caller
/// has passed its pre-lock checks and is waiting for the held asset row.
async fn wait_until_blocked_count(pool: &PgPool, count: i64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock' \
               AND pid <> pg_backend_pid()",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "caller never blocked on the asset lock"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The committed downgrade `editor` -> `viewer`, in one transaction. Written
/// directly because the service grant write would itself queue on the held lock.
async fn downgrade_editor_to_viewer(pool: &PgPool, org: Uuid, asset: Uuid, user: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE workspace_asset_grants SET role = 'viewer', updated_at = now() \
         WHERE org_id = $1 AND asset_id = $2 AND subject_type = 'user' AND subject_id = $3",
    )
    .bind(org)
    .bind(asset)
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 \
           AND subject_type = 'user' AND subject_id = $3 AND relation IN ('editor', 'commenter')",
    )
    .bind(org)
    .bind(asset)
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// The committed full revocation of one user's grant on an asset.
async fn revoke_grant(pool: &PgPool, org: Uuid, asset: Uuid, user: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "DELETE FROM workspace_asset_grants \
         WHERE org_id = $1 AND asset_id = $2 AND subject_type = 'user' AND subject_id = $3",
    )
    .bind(org)
    .bind(asset)
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 \
           AND subject_type = 'user' AND subject_id = $3",
    )
    .bind(org)
    .bind(asset)
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Runs `future` against the held asset row: waits until it blocks on the row,
/// commits `revoke`, releases the row, and returns its result.
async fn staged<T, F, R>(
    pool: &PgPool,
    org: Uuid,
    asset_id: Uuid,
    revoke: R,
    future: F,
) -> Result<T, WorkspaceError>
where
    T: Send + 'static,
    F: Future<Output = Result<T, WorkspaceError>> + Send + 'static,
    R: Future<Output = ()> + Send + 'static,
{
    let holder = hold_asset_lock(pool, org, asset_id).await;
    let task = tokio::spawn(future);
    wait_until_blocked_count(pool, 1).await;
    revoke.await;
    holder.commit().await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged call finished")
        .expect("the staged call task panicked")
}

async fn title_of(pool: &PgPool, org: Uuid, asset: Uuid) -> String {
    sqlx::query_scalar("SELECT title FROM workspace_assets WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(asset)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn audit_count(pool: &PgPool, action: &str, object_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = $1 AND object_id = $2")
        .bind(action)
        .bind(object_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn asset_count(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_rename_by_an_editor_downgraded_while_waiting_for_the_asset_lock_is_refused() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let editor_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let editor = env.caller(editor_id, OrgRole::Member);
    let asset = env.my_drive_doc(&owner, "Original").await;
    env.grant_user(&owner, asset, editor_id, AssetRole::Editor)
        .await;

    let pool = env.pool.clone();
    let revoke_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged(
        &pool,
        org,
        asset,
        async move { downgrade_editor_to_viewer(&revoke_pool, org, asset, editor_id).await },
        async move {
            spawned
                .rename_asset(&editor, asset, "Renamed".to_owned())
                .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "an editor downgraded before the lock was granted cannot rename, got {result:?}"
    );
    assert_eq!(title_of(&env.pool, org, asset).await, "Original");
    assert_eq!(
        audit_count(&env.pool, "workspace.asset_renamed", asset).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_rename_by_an_editor_revoked_while_waiting_for_the_asset_lock_is_not_found() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let editor_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let editor = env.caller(editor_id, OrgRole::Member);
    let asset = env.my_drive_doc(&owner, "Original").await;
    env.grant_user(&owner, asset, editor_id, AssetRole::Editor)
        .await;

    let pool = env.pool.clone();
    let revoke_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged(
        &pool,
        org,
        asset,
        async move { revoke_grant(&revoke_pool, org, asset, editor_id).await },
        async move {
            spawned
                .rename_asset(&editor, asset, "Renamed".to_owned())
                .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::NotFound)),
        "an editor revoked before the lock was granted cannot rename, got {result:?}"
    );
    assert_eq!(title_of(&env.pool, org, asset).await, "Original");
    assert_eq!(
        audit_count(&env.pool, "workspace.asset_renamed", asset).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_duplicate_by_a_viewer_revoked_while_waiting_for_the_asset_lock_is_not_found() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let viewer_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let viewer = env.caller(viewer_id, OrgRole::Member);
    let asset = env.my_drive_doc(&owner, "Original").await;
    env.grant_user(&owner, asset, viewer_id, AssetRole::Viewer)
        .await;
    let before = asset_count(&env.pool, env.org).await;

    let pool = env.pool.clone();
    let revoke_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged(
        &pool,
        org,
        asset,
        async move { revoke_grant(&revoke_pool, org, asset, viewer_id).await },
        async move { spawned.duplicate_asset(&viewer, asset, None).await },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::NotFound)),
        "a viewer revoked before the lock was granted cannot duplicate, got {result:?}"
    );
    assert_eq!(
        asset_count(&env.pool, env.org).await,
        before,
        "the refused duplicate wrote no copy"
    );
    assert_eq!(
        audit_count(&env.pool, "workspace.asset_duplicated", asset).await,
        0
    );
    env.finish().await;
}

fn my_drive_query() -> AssetListQuery {
    AssetListQuery {
        view: View::MyDrive,
        space_id: None,
        q: None,
        kinds: Vec::new(),
        owner_id: None,
        sort: AssetSort::default(),
        limit: 50,
    }
}

#[tokio::test]
async fn a_member_turned_guest_has_no_duplicate_offer_on_a_pre_demotion_my_drive_asset() {
    let env = Env::new().await;
    env.person(OrgRole::Owner).await;
    let person_id = env.person(OrgRole::Member).await;
    let member = env.caller(person_id, OrgRole::Member);
    let asset = env.my_drive_doc(&member, "Mine").await;
    let trashed_asset = env.my_drive_doc(&member, "Mine trashed").await;
    env.ws.trash_asset(&member, trashed_asset).await.unwrap();
    let before = env.ws.get_asset(&member, asset).await.unwrap();
    assert!(
        before.access.can_duplicate,
        "the member duplicates their own My Drive asset: {:?}",
        before.access
    );

    // Demote member to guest: the org role and its org tuples change, the asset's
    // owner tuples still name the old `user` subject, and the guest subject
    // never matched them.
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(env.org)
        .bind(person_id)
        .execute(&env.pool)
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'org' AND subject_type = 'user' AND subject_id = $2",
    )
    .bind(env.org)
    .bind(person_id)
    .execute(&env.pool)
    .await
    .unwrap();
    let guest = env.caller(person_id, OrgRole::Guest);

    let err = env
        .ws
        .duplicate_asset(&guest, asset, None)
        .await
        .unwrap_err();
    assert!(
        matches!(err, WorkspaceError::NotFound),
        "the duplicate request refuses the demoted guest: {err:?}"
    );
    let listed = env
        .ws
        .list_assets(&guest, &my_drive_query(), None)
        .await
        .unwrap();
    let shown = listed
        .data
        .iter()
        .find(|view| view.id == asset)
        .expect("the demoted guest's My Drive list still shows the asset row");
    assert!(
        !shown.access.can_duplicate,
        "the view agrees with the duplicate request: {:?}",
        shown.access
    );
    assert!(
        !shown.access.can_rename && !shown.access.can_move,
        "no rename or move is offered on the pre-demotion asset either: {:?}",
        shown.access
    );
    let trash_listed = env
        .ws
        .list_assets(
            &guest,
            &AssetListQuery {
                view: View::Trash,
                space_id: None,
                q: None,
                kinds: Vec::new(),
                owner_id: None,
                sort: AssetSort::default(),
                limit: 50,
            },
            None,
        )
        .await
        .unwrap();
    assert!(
        !trash_listed
            .data
            .iter()
            .any(|view| view.id == trashed_asset),
        "the pre-demotion trashed asset never lists in the demoted guest's Trash"
    );
    let outcome = env.ws.empty_trash(&guest, 500, None).await.unwrap();
    assert_eq!(
        outcome.purged_count, 0,
        "Empty Trash purges nothing: {outcome:?}"
    );
    assert_eq!(
        outcome.skipped_refused_count, 0,
        "the pre-demotion asset is not even examined: {outcome:?}"
    );
    assert_eq!(
        outcome.skipped_held_count, 0,
        "nothing is held: {outcome:?}"
    );
    let surviving: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_assets          WHERE org_id = $1 AND id = $2 AND trashed_at IS NOT NULL)",
    )
    .bind(env.org)
    .bind(trashed_asset)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(
        surviving,
        "the pre-demotion asset survives Empty Trash trashed"
    );
    let err = env.ws.get_asset(&guest, asset).await.unwrap_err();
    assert!(
        matches!(err, WorkspaceError::NotFound),
        "the demoted guest cannot open the pre-demotion asset: {err:?}"
    );

    // Positive control: an asset created by a guest keeps guest-subject owner
    // tuples, so the offer and the request both succeed.
    let guest_id = env.person(OrgRole::Guest).await;
    let born_guest = env.caller(guest_id, OrgRole::Guest);
    let mine = env.my_drive_doc(&born_guest, "Born guest mine").await;
    let mine_view = env.ws.get_asset(&born_guest, mine).await.unwrap();
    assert!(
        mine_view.access.can_duplicate,
        "a guest-created My Drive asset still offers a duplicate: {:?}",
        mine_view.access
    );
    let copy = env
        .ws
        .duplicate_asset(&born_guest, mine, None)
        .await
        .unwrap();
    assert_ne!(copy.id, mine, "the guest duplicate lands as a new asset");
    env.ws.trash_asset(&born_guest, mine).await.unwrap();
    let guest_trash = env
        .ws
        .list_assets(
            &born_guest,
            &AssetListQuery {
                view: View::Trash,
                space_id: None,
                q: None,
                kinds: Vec::new(),
                owner_id: None,
                sort: AssetSort::default(),
                limit: 50,
            },
            None,
        )
        .await
        .unwrap();
    assert!(
        guest_trash.data.iter().any(|view| view.id == mine),
        "a genuine guest's trashed My Drive asset lists in Trash"
    );
    let outcome = env.ws.empty_trash(&born_guest, 500, None).await.unwrap();
    assert_eq!(
        outcome.purged_count, 1,
        "a genuine guest still purges their own My Drive asset: {outcome:?}"
    );

    env.finish().await;
}

/// The committed deactivation of one membership: `deactivated_at` set, tuples left
/// in place, so only the live-membership judgment can refuse the waiting caller.
async fn deactivate(pool: &PgPool, org: Uuid, user: Uuid) {
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
}

/// Runs `future` against the held asset row: waits until it blocks, commits
/// `revoke`, then trashes the row inside the holder transaction (which already
/// holds the row lock), releases it, and returns the result.
async fn staged_trash<T, F, R>(
    pool: &PgPool,
    org: Uuid,
    asset_id: Uuid,
    revoke: R,
    future: F,
) -> Result<T, WorkspaceError>
where
    T: Send + 'static,
    F: Future<Output = Result<T, WorkspaceError>> + Send + 'static,
    R: Future<Output = ()> + Send + 'static,
{
    let mut holder = hold_asset_lock(pool, org, asset_id).await;
    let task = tokio::spawn(future);
    wait_until_blocked_count(pool, 1).await;
    revoke.await;
    sqlx::query(
        "UPDATE workspace_assets \
         SET trashed_at = now(), purge_at = now() + interval '30 days' \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(asset_id)
    .execute(&mut *holder)
    .await
    .unwrap();
    holder.commit().await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged call finished")
        .expect("the staged call task panicked")
}

/// Direct viewer and editor tuples for one user on one Space, as a Space grant
/// written while a request waits would leave them.
async fn grant_space_editor(pool: &PgPool, org: Uuid, space_id: Uuid, user: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    for relation in ["viewer", "editor"] {
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id, \
              subject_relation) \
             VALUES ($1, $2, 'space', $3, $4, 'user', $5, NULL) \
             ON CONFLICT DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(space_id)
        .bind(relation)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn a_rename_by_a_deactivated_editor_waiting_for_the_asset_lock_is_refused() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let editor_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let editor = env.caller(editor_id, OrgRole::Member);
    let asset = env.my_drive_doc(&owner, "Original").await;
    env.grant_user(&owner, asset, editor_id, AssetRole::Editor)
        .await;

    let pool = env.pool.clone();
    let revoke_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged(
        &pool,
        org,
        asset,
        async move { deactivate(&revoke_pool, org, editor_id).await },
        async move {
            spawned
                .rename_asset(&editor, asset, "Renamed".to_owned())
                .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a deactivated editor cannot rename, got {result:?}"
    );
    assert_eq!(title_of(&env.pool, org, asset).await, "Original");
    assert_eq!(
        audit_count(&env.pool, "workspace.asset_renamed", asset).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_duplicate_by_a_deactivated_viewer_waiting_for_the_asset_lock_is_refused() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let viewer_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let viewer = env.caller(viewer_id, OrgRole::Member);
    let asset = env.my_drive_doc(&owner, "Original").await;
    env.grant_user(&owner, asset, viewer_id, AssetRole::Viewer)
        .await;
    let before = asset_count(&env.pool, env.org).await;

    let pool = env.pool.clone();
    let revoke_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged(
        &pool,
        org,
        asset,
        async move { deactivate(&revoke_pool, org, viewer_id).await },
        async move { spawned.duplicate_asset(&viewer, asset, None).await },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a deactivated viewer cannot duplicate, got {result:?}"
    );
    assert_eq!(asset_count(&env.pool, env.org).await, before);
    env.finish().await;
}

#[tokio::test]
async fn a_rename_revoked_and_trashed_while_waiting_is_not_found_not_trashed() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let editor_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let editor = env.caller(editor_id, OrgRole::Member);
    let asset = env.my_drive_doc(&owner, "Original").await;
    env.grant_user(&owner, asset, editor_id, AssetRole::Editor)
        .await;
    let pool = env.pool.clone();
    let revoke_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged_trash(
        &pool,
        org,
        asset,
        async move { revoke_grant(&revoke_pool, org, asset, editor_id).await },
        async move {
            spawned
                .rename_asset(&editor, asset, "Renamed".to_owned())
                .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::NotFound)),
        "revoked and trashed answers 404, never 409: {result:?}"
    );
    assert_eq!(
        audit_count(&env.pool, "workspace.asset_renamed", asset).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_duplicate_revoked_and_trashed_while_waiting_is_not_found_not_trashed() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let viewer_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let viewer = env.caller(viewer_id, OrgRole::Member);
    let asset = env.my_drive_doc(&owner, "Original").await;
    env.grant_user(&owner, asset, viewer_id, AssetRole::Viewer)
        .await;
    let before = asset_count(&env.pool, env.org).await;
    let pool = env.pool.clone();
    let revoke_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged_trash(
        &pool,
        org,
        asset,
        async move { revoke_grant(&revoke_pool, org, asset, viewer_id).await },
        async move { spawned.duplicate_asset(&viewer, asset, None).await },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::NotFound)),
        "revoked and trashed answers 404, never 409: {result:?}"
    );
    assert_eq!(asset_count(&env.pool, env.org).await, before);
    env.finish().await;
}

#[tokio::test]
async fn a_duplicate_granted_space_editor_while_waiting_answers_a_fresh_view() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let member_id = env.person(OrgRole::Member).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    let member = env.caller(member_id, OrgRole::Member);
    let space_id = env
        .ws
        .create_space(
            &owner,
            CreateSpace {
                name: "Shared".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap()
        .id;
    let source = env
        .ws
        .create_asset(
            &owner,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Source".to_owned(),
                space_id: Some(space_id),
            },
        )
        .await
        .unwrap()
        .id;
    env.grant_user(&owner, source, member_id, AssetRole::Viewer)
        .await;
    let pool = env.pool.clone();
    let grant_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged(
        &pool,
        org,
        source,
        async move { grant_space_editor(&grant_pool, org, space_id, member_id).await },
        async move { spawned.duplicate_asset(&member, source, None).await },
    )
    .await;
    let copy = result.expect("the duplicate lands in the newly granted Space");
    assert_eq!(
        copy.space.as_ref().map(|space| space.id),
        Some(space_id),
        "the copy stays in the Space: {copy:?}"
    );
    assert_eq!(copy.space_scope, SpaceScope::VisibleSpace);
    assert!(
        copy.access.can_rename && copy.access.can_move,
        "the answer carries fresh Space editor flags: {:?}",
        copy.access
    );
    env.finish().await;
}
