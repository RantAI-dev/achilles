//! Live standing judged under the asset lock: a caller demoted to guest or
//! deactivated while a purge waits for the row is refused through the live
//! caller, and a deactivated viewer on a trashed asset answers
//! `403 PermissionDenied`, never `409 AssetTrashed`, on rename and duplicate.

use achilles_auth::OrgRole;
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::AssetRole;
use sqlx::PgPool;
use uuid::Uuid;

use super::{Env, asset_count, audit_count, deactivate, service, staged, staged_trash, title_of};

/// The committed demotion `member` -> `guest`: the org role and its org tuples
/// change, the asset tuples still name the old `user` subject.
async fn demote_to_guest(pool: &PgPool, org: Uuid, user: Uuid) {
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'org' AND subject_type = 'user' AND subject_id = $2",
    )
    .bind(org)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_purge_by_a_member_demoted_to_guest_while_waiting_for_the_asset_lock_is_refused() {
    let env = Env::new().await;
    let person_id = env.person(OrgRole::Member).await;
    let member = env.caller(person_id, OrgRole::Member);
    let asset = env.my_drive_doc(&member, "Mine").await;
    env.ws.trash_asset(&member, asset).await.unwrap();

    let pool = env.pool.clone();
    let demote_pool = env.pool.clone();
    let spawned = service(env.pool.clone());
    let org = env.org;
    let result = staged(
        &pool,
        org,
        asset,
        async move { demote_to_guest(&demote_pool, org, person_id).await },
        async move { spawned.purge_asset(&member, asset).await },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a demoted guest cannot purge a pre-demotion My Drive asset, got {result:?}"
    );
    let surviving: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_assets \
         WHERE org_id = $1 AND id = $2 AND trashed_at IS NOT NULL)",
    )
    .bind(org)
    .bind(asset)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(surviving, "the refused purge left the trashed row in place");
    env.finish().await;
}

#[tokio::test]
async fn a_rename_by_a_deactivated_editor_on_a_trashed_asset_is_denied_not_trashed() {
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
        "a deactivated editor on a trashed asset is denied, never 409: {result:?}"
    );
    assert_eq!(title_of(&env.pool, org, asset).await, "Original");
    assert_eq!(
        audit_count(&env.pool, "workspace.asset_renamed", asset).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_duplicate_by_a_deactivated_viewer_on_a_trashed_asset_is_denied_not_trashed() {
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
        async move { deactivate(&revoke_pool, org, viewer_id).await },
        async move { spawned.duplicate_asset(&viewer, asset, None).await },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a deactivated viewer on a trashed asset is denied, never 409: {result:?}"
    );
    assert_eq!(asset_count(&env.pool, env.org).await, before);
    env.finish().await;
}
