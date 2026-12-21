#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The serialization and deleted-Space cases of the space-manager lock suite.

use super::*;

#[tokio::test]
async fn update_and_real_member_removal_serialize_on_the_space_lock() {
    let env = Env::new().await;
    let (owner, manager, space_id) = env.manager_space().await;
    let pool = env.db.pool.clone();
    let manager_caller = env.caller(&manager);
    let manager_id = manager.id;
    let ws = env.spawned_service();
    let holder = hold_space_lock(&pool, env.org, space_id).await;
    let rename = tokio::spawn(async move {
        ws.update_space(
            &manager_caller,
            space_id,
            UpdateSpace {
                name: Some("Serialized rename".to_owned()),
                ..UpdateSpace::default()
            },
        )
        .await
    });
    wait_until_blocked_count(&pool, 1).await;
    let owner_caller = env.caller(&owner);
    let ws = env.spawned_service();
    let removal = tokio::spawn(async move {
        ws.remove_space_member(&owner_caller, space_id, manager_id)
            .await
    });
    wait_until_blocked_count(&pool, 2).await;
    holder.commit().await.unwrap();
    let renamed = tokio::time::timeout(Duration::from_secs(10), rename)
        .await
        .expect("the rename finished")
        .expect("the rename task panicked");
    assert!(
        matches!(&renamed, Ok(space) if space.name == "Serialized rename"),
        "the rename queued first completes first, got {renamed:?}"
    );
    let removed = tokio::time::timeout(Duration::from_secs(10), removal)
        .await
        .expect("the removal finished")
        .expect("the removal task panicked");
    assert!(
        matches!(removed, Ok(())),
        "the removal then completes, got {removed:?}"
    );
    assert_eq!(member_role(&pool, space_id, manager.id).await, None);
    assert_eq!(
        audit_count(&pool, "workspace.space_updated", space_id).await,
        1
    );
    assert_eq!(
        audit_count(&pool, "workspace.space_member_removed", space_id).await,
        1
    );
    env.finish().await;
}

#[tokio::test]
async fn a_non_owner_cannot_restore_when_the_space_is_gone() {
    let env = Env::new().await;
    let (owner, manager, space_id) = env.manager_space().await;
    let asset_id = env.trashed_asset_in(&owner, space_id).await;
    let pool = env.db.pool.clone();
    // Simulate the later Space deletion, tuples included, as a future delete
    // would leave it (replication off, since the FK is NO ACTION meanwhile).
    let mut conn = pool.acquire().await.unwrap();
    let org = env.org;
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "SET session_replication_role = replica; \
         DELETE FROM permission_tuples WHERE org_id = '{org}' AND object_type = 'space' \
           AND object_id = '{space_id}'; \
         DELETE FROM workspace_spaces WHERE org_id = '{org}' AND id = '{space_id}'; \
         SET session_replication_role = DEFAULT"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    drop(conn);
    let result = env.ws.restore_asset(&env.caller(&manager), asset_id).await;
    assert!(
        matches!(
            result,
            Err(WorkspaceError::NotFound | WorkspaceError::PermissionDenied)
        ),
        "a non-owner cannot restore into My Drive when the Space is gone, got {result:?}"
    );
    let (trashed, pointing_at): (bool, Option<Uuid>) = sqlx::query_as(
        "SELECT trashed_at IS NOT NULL, space_id FROM workspace_assets WHERE id = $1",
    )
    .bind(asset_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(trashed, "the asset stays in Trash");
    assert_eq!(pointing_at, Some(space_id), "the asset was not moved");
    assert_eq!(
        audit_count(&pool, "workspace.asset_restored", asset_id).await,
        0
    );
    env.finish().await;
}
