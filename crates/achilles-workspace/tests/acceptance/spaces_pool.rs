//! W4-30 regression: changing a Space's team while twenty callers run at once must not
//! deadlock on the pool. `update_space` holds a transaction connection and asks the
//! permission service about the caller's team standing; on the pool that second question
//! waits for a connection the transaction itself is holding, so with the server's default
//! pool of 10 the first ten updates starve each other (and the other ten) until the
//! acquire timeout. The pool here is the server's default (10 connections, 3 s acquire
//! wait), and the caller is a plain member who leads the team, so neither the org-admin
//! shortcut nor a skipped creation-policy check can hide the team questions.

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::WorkspaceService;
use achilles_workspace::spaces::SpaceAccessRole;
use achilles_workspace::spaces::SpaceVisibility;
use achilles_workspace::spaces::UpdateSpace;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::sync::Barrier;
use uuid::Uuid;

use crate::support::{Env, create_space, create_team, new_space};

#[tokio::test]
async fn twenty_concurrent_team_changes_succeed_on_the_default_pool() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    // A plain member (never an org admin) who leads the target team: the update must
    // really ask `team#lead`/`team#member`, and the default `admins_and_leads` policy
    // must really ask whether the caller leads a team.
    let lead = env.person(OrgRole::Member).await;
    let teammate = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[teammate], false).await;
    let caller = env.caller(&lead);
    assert!(
        !caller.is_org_admin(),
        "precondition: the caller is not an org admin"
    );
    assert!(
        env.ws.get_settings(&caller).await.unwrap().can_create_space,
        "precondition: the caller may create under the default admins_and_leads policy"
    );

    // Twenty private Spaces the caller manages (named manager; the owner created them),
    // each changed from private to this team by one concurrent update below.
    let mut space_ids: Vec<Uuid> = Vec::new();
    for i in 0..20 {
        let mut input = new_space(&format!("Pool space {i}"), SpaceVisibility::Private);
        input.manager_ids = vec![lead.id];
        space_ids.push(create_space(&env, &owner, input).await.id);
    }

    // A second pool over the same test database, sized like the server's default:
    // 10 connections and a 3 s acquire wait (`.env.example` defaults), shared by the
    // workspace service and its permission service, exactly as production wires them.
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL is set");
    let options = PgConnectOptions::from_str(&url)
        .expect("TEST_DATABASE_URL parses")
        .database(env.db.db_name())
        .options([("synchronous_commit", "off")]);
    let pool = PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(options)
        .await
        .expect("connect with the default-sized pool");
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let ws = Arc::new(WorkspaceService::new(
        pool.clone(),
        perm,
        WorkspaceHooks::default(),
    ));

    let barrier = Arc::new(Barrier::new(space_ids.len()));
    let mut handles = Vec::new();
    for space_id in space_ids {
        let ws = Arc::clone(&ws);
        let caller = caller.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            ws.update_space(
                &caller,
                space_id,
                UpdateSpace {
                    visibility: Some(SpaceVisibility::Team),
                    team_id: Some(Some(team.id)),
                    ..UpdateSpace::default()
                },
            )
            .await
        }));
    }
    let joined = tokio::time::timeout(Duration::from_secs(60), async move {
        let mut results = Vec::new();
        for handle in handles {
            results.push(handle.await);
        }
        results
    })
    .await;
    let results = joined.unwrap_or_else(|_| {
        panic!("twenty concurrent team changes did not finish within 60 s (pool deadlock?)")
    });

    let mut failures: Vec<String> = Vec::new();
    for (index, result) in results.into_iter().enumerate() {
        match result {
            Ok(Ok(space)) => {
                assert_eq!(space.visibility, SpaceVisibility::Team, "space {index}");
                assert_eq!(space.team_id, Some(team.id), "space {index}");
                assert_eq!(
                    space.access.role,
                    SpaceAccessRole::Manager,
                    "the team lead manages space {index}"
                );
            }
            Ok(Err(err)) => failures.push(format!("update {index}: {err:?}")),
            Err(err) => failures.push(format!("update {index} task: {err}")),
        }
    }
    assert!(
        failures.is_empty(),
        "every concurrent team change must succeed, got: {}",
        failures.join("; ")
    );

    let stored: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_spaces \
         WHERE org_id = $1 AND visibility = 'team' AND team_id = $2",
    )
    .bind(env.org)
    .bind(team.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(
        stored, 20,
        "all twenty Spaces name the team in the database"
    );

    pool.close().await;
    env.finish().await;
}
