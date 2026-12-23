//! The right to change a document's versions, judged by the workspace on the store's transaction: each
//! refusal, the order they answer in, and a downgrade that commits while the call waits for the asset.

use achilles_auth::OrgRole;
use achilles_crdt::{
    BoxFuture, CrdtStore, VersionChange, VersionDenied, VersionError, VersionGuard, VersionScope,
};
use achilles_workspace::assets::AssetRole;
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceService};
use sqlx::PgConnection;
use uuid::Uuid;

use super::{Env, audit_count, deactivate, downgrade_editor_to_viewer, service, staged};

#[derive(Clone, Copy, Debug)]
enum Answer {
    Allowed,
    NotFound,
    Denied,
}

#[tokio::test]
async fn each_refusal_answers_in_the_order_unseen_inactive_trashed_not_an_editor() {
    let editor = Some(AssetRole::Editor);
    let viewer = Some(AssetRole::Viewer);
    // (grant, deactivated, trashed, answer)
    let cases = [
        (editor, false, false, Answer::Allowed),
        (viewer, false, false, Answer::Denied),
        (Some(AssetRole::Commenter), false, false, Answer::Denied),
        (None, false, false, Answer::NotFound),
        (editor, true, false, Answer::Denied),
        (None, true, false, Answer::NotFound),
        (editor, false, true, Answer::NotFound),
        (viewer, false, true, Answer::NotFound),
        (editor, true, true, Answer::Denied),
        (None, true, true, Answer::NotFound),
    ];
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let owner = env.caller(owner_id, OrgRole::Owner);
    for (grant, deactivated, trashed, answer) in cases {
        let asset = env.my_drive_doc(&owner, "Launch plan").await;
        let user = env.person(OrgRole::Member).await;
        if let Some(role) = grant {
            env.grant_user(&owner, asset, user, role).await;
        }
        if deactivated {
            deactivate(&env.pool, env.org, user).await;
        }
        if trashed {
            env.ws.trash_asset(&owner, asset).await.unwrap();
        }
        let caller = env.caller(user, OrgRole::Member);
        let mut tx = env.pool.begin().await.unwrap();
        let result = env.ws.check_version_write_on(&mut tx, &caller, asset).await;
        tx.rollback().await.unwrap();
        let expected = match answer {
            Answer::Allowed => result.is_ok(),
            Answer::NotFound => matches!(result, Err(WorkspaceError::NotFound)),
            Answer::Denied => matches!(result, Err(WorkspaceError::PermissionDenied)),
        };
        assert!(
            expected,
            "{grant:?}, deactivated {deactivated}, trashed {trashed}: {answer:?}, got {result:?}"
        );
    }
    env.finish().await;
}

/// The workspace as the store's guard, as the server wires it.
struct Guard {
    workspace: WorkspaceService,
    caller: WorkspaceCaller,
    asset: Uuid,
}

fn denied(err: WorkspaceError) -> VersionDenied {
    match err {
        WorkspaceError::NotFound => VersionDenied::NotFound,
        WorkspaceError::PermissionDenied => VersionDenied::Forbidden,
        other => VersionDenied::Failed(Box::new(other)),
    }
}

impl VersionGuard for Guard {
    fn check<'a>(&'a self, conn: &'a mut PgConnection) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async move {
            self.workspace
                .check_version_write_on(conn, &self.caller, self.asset)
                .await
                .map_err(denied)
        })
    }

    fn record<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        change: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async move {
            let VersionChange::Named { version_id, name } = change else {
                panic!("unexpected change {change:?}");
            };
            self.workspace
                .record_version_named_on(conn, &self.caller, self.asset, *version_id, name)
                .await
                .map_err(denied)
        })
    }
}

#[tokio::test]
async fn naming_by_an_editor_downgraded_while_waiting_for_the_asset_lock_is_refused() {
    for downgraded in [true, false] {
        let env = Env::new().await;
        let owner_id = env.person(OrgRole::Owner).await;
        let editor_id = env.person(OrgRole::Member).await;
        let owner = env.caller(owner_id, OrgRole::Owner);
        let asset = env.my_drive_doc(&owner, "Launch plan").await;
        env.grant_user(&owner, asset, editor_id, AssetRole::Editor)
            .await;

        let org = env.org;
        let guard = Guard {
            workspace: service(env.pool.clone()),
            caller: env.caller(editor_id, OrgRole::Member),
            asset,
        };
        let store = CrdtStore::new(env.pool.clone());
        let revoke_pool = env.pool.clone();
        let result = staged(
            &env.pool,
            org,
            asset,
            async move {
                if downgraded {
                    downgrade_editor_to_viewer(&revoke_pool, org, asset, editor_id).await;
                }
            },
            async move {
                let scope = VersionScope {
                    org_id: org,
                    asset_id: asset,
                    actor_id: editor_id,
                };
                match store.name_live_state(&scope, "Draft", &guard).await {
                    Ok(version) => Ok(version.id),
                    Err(VersionError::Denied(VersionDenied::Forbidden)) => {
                        Err(WorkspaceError::PermissionDenied)
                    }
                    Err(other) => panic!("{other:?}"),
                }
            },
        )
        .await;

        assert_eq!(result.is_err(), downgraded, "{result:?}");
        let written = i64::from(!downgraded);
        let rows: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM crdt_snapshots WHERE asset_id = $1), \
             (SELECT count(*) FROM crdt_heads WHERE asset_id = $1)",
        )
        .bind(asset)
        .fetch_one(&env.pool)
        .await
        .unwrap();
        assert_eq!(rows, (written, written));
        let audited = audit_count(&env.pool, "workspace.asset_version_named", asset).await;
        assert_eq!(audited, written);
        env.finish().await;
    }
}
