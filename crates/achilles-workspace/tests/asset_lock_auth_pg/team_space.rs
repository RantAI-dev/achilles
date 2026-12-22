//! Manual Team Space creation judged under the team lock: an outgoing lead whose
//! creation waits behind a lead transfer is refused once the transfer commits.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_workspace::WorkspaceError;
use achilles_workspace::spaces::{CreateSpace, SpaceVisibility};
use uuid::Uuid;

use super::{Env, service, wait_until_blocked_count};

#[tokio::test]
async fn a_team_space_by_an_outgoing_lead_waiting_behind_a_transfer_is_refused() {
    use achilles_contacts::teams::{CreateTeam, TeamService};
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let lead_id = env.person(OrgRole::Member).await;
    let new_lead_id = env.person(OrgRole::Member).await;
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(env.pool.clone()));
    let teams = TeamService::new(env.pool.clone(), perm);
    let contacts_owner = achilles_contacts::Caller {
        user_id: owner_id,
        org_id: env.org,
        role: OrgRole::Owner,
        request_id: None,
    };
    let team = teams
        .create(
            &contacts_owner,
            CreateTeam {
                handle: "outgoing".to_owned(),
                name: "Outgoing".to_owned(),
                description: String::new(),
                lead_id: lead_id.to_string(),
                member_ids: Vec::new(),
                auto_space: false,
            },
        )
        .await
        .unwrap();
    // Hold the team row the way a lead transfer does; creation queues its
    // KEY SHARE behind it after passing its pre-lock lead check.
    let mut holder = env.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM teams WHERE org_id = $1 AND id = $2 FOR UPDATE")
        .bind(env.org)
        .bind(team.id)
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let lead = env.caller(lead_id, OrgRole::Member);
    let spawned = service(env.pool.clone());
    let org = env.org;
    let team_id = team.id;
    let task = tokio::spawn(async move {
        spawned
            .create_space(
                &lead,
                CreateSpace {
                    name: "Team Space".to_owned(),
                    description: None,
                    visibility: SpaceVisibility::Team,
                    default_access: None,
                    team_id: Some(team_id),
                    icon: None,
                    manager_ids: Vec::new(),
                    member_ids: Vec::new(),
                },
            )
            .await
    });
    wait_until_blocked_count(&env.pool, 1).await;
    // The transfer itself runs inside the holder transaction, which already
    // holds the team lock the creation is waiting behind.
    sqlx::query("UPDATE teams SET lead_id = $1 WHERE org_id = $2 AND id = $3")
        .bind(new_lead_id)
        .bind(org)
        .bind(team_id)
        .execute(&mut *holder)
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples WHERE org_id = $1 AND object_type = 'team' \
         AND object_id = $2 AND relation = 'lead' AND subject_id = $3",
    )
    .bind(org)
    .bind(team_id)
    .bind(lead_id)
    .execute(&mut *holder)
    .await
    .unwrap();
    for relation in ["lead", "member"] {
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id, \
              subject_relation) VALUES ($1, $2, 'team', $3, $4, 'user', $5, NULL)",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(team_id)
        .bind(relation)
        .bind(new_lead_id)
        .execute(&mut *holder)
        .await
        .unwrap();
    }
    holder.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged creation finished")
        .expect("the staged creation task panicked");
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "an outgoing lead cannot create the Team Space, got {result:?}"
    );
    let spaces: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_spaces WHERE org_id = $1 AND team_id = $2",
    )
    .bind(env.org)
    .bind(team_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(spaces, 0, "the refused creation wrote no Space");
    env.finish().await;
}

/// One team led by `lead_id`, created by the org owner; returns the team id.
async fn team_led_by(env: &Env, owner_id: Uuid, lead_id: Uuid) -> Uuid {
    use achilles_contacts::teams::{CreateTeam, TeamService};
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(env.pool.clone()));
    let teams = TeamService::new(env.pool.clone(), perm);
    let contacts_owner = achilles_contacts::Caller {
        user_id: owner_id,
        org_id: env.org,
        role: OrgRole::Owner,
        request_id: None,
    };
    teams
        .create(
            &contacts_owner,
            CreateTeam {
                handle: "led".to_owned(),
                name: "Led".to_owned(),
                description: String::new(),
                lead_id: lead_id.to_string(),
                member_ids: Vec::new(),
                auto_space: false,
            },
        )
        .await
        .unwrap()
        .id
}

/// Holds the team row `FOR UPDATE` and spawns a Team Space creation by `caller`
/// behind it, ready for the staged change and the holder commit.
async fn staged_creation(
    env: &Env,
    caller: achilles_workspace::caller::WorkspaceCaller,
    team_id: Uuid,
) -> (
    sqlx::Transaction<'_, sqlx::Postgres>,
    tokio::task::JoinHandle<Result<achilles_workspace::spaces::Space, WorkspaceError>>,
) {
    let mut holder = env.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM teams WHERE org_id = $1 AND id = $2 FOR UPDATE")
        .bind(env.org)
        .bind(team_id)
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let spawned = service(env.pool.clone());
    let task = tokio::spawn(async move {
        spawned
            .create_space(
                &caller,
                CreateSpace {
                    name: "Team Space".to_owned(),
                    description: None,
                    visibility: SpaceVisibility::Team,
                    default_access: None,
                    team_id: Some(team_id),
                    icon: None,
                    manager_ids: Vec::new(),
                    member_ids: Vec::new(),
                },
            )
            .await
    });
    wait_until_blocked_count(&env.pool, 1).await;
    (holder, task)
}

async fn team_space_count(env: &Env, team_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_spaces WHERE org_id = $1 AND team_id = $2")
        .bind(env.org)
        .bind(team_id)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_team_space_by_a_deactivated_lead_waiting_behind_the_team_lock_is_refused() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let lead_id = env.person(OrgRole::Member).await;
    let team_id = team_led_by(&env, owner_id, lead_id).await;
    let lead = env.caller(lead_id, OrgRole::Member);
    let (holder, task) = staged_creation(&env, lead, team_id).await;
    // Deactivation keeps the `team#lead` tuple; only the unconditional active
    // check under the lock refuses this creation.
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(env.org)
        .bind(lead_id)
        .execute(&env.pool)
        .await
        .unwrap();
    holder.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged creation finished")
        .expect("the staged creation task panicked");
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a deactivated lead cannot create the Team Space, got {result:?}"
    );
    assert_eq!(team_space_count(&env, team_id).await, 0);
    env.finish().await;
}

#[tokio::test]
async fn a_team_space_by_an_admin_demoted_under_admins_only_while_waiting_is_refused() {
    let env = Env::new().await;
    let owner_id = env.person(OrgRole::Owner).await;
    let admin_id = env.person(OrgRole::Admin).await;
    let team_id = team_led_by(&env, owner_id, admin_id).await;
    // Under `admins_only` only a live admin may create; the lead tuple alone
    // (retained through the demotion) must not carry the creation.
    sqlx::query(
        "INSERT INTO workspace_org_settings (id, org_id, space_creation_policy) \
         VALUES ($1, $2, 'admins_only') \
         ON CONFLICT ON CONSTRAINT uq_workspace_org_settings_org_id DO UPDATE \
         SET space_creation_policy = EXCLUDED.space_creation_policy, updated_at = now()",
    )
    .bind(Uuid::now_v7())
    .bind(env.org)
    .execute(&env.pool)
    .await
    .unwrap();
    let admin = env.caller(admin_id, OrgRole::Admin);
    let (holder, task) = staged_creation(&env, admin, team_id).await;
    sqlx::query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2")
        .bind(env.org)
        .bind(admin_id)
        .execute(&env.pool)
        .await
        .unwrap();
    holder.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged creation finished")
        .expect("the staged creation task panicked");
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a demoted admin cannot create under admins_only, got {result:?}"
    );
    assert_eq!(team_space_count(&env, team_id).await, 0);
    env.finish().await;
}
