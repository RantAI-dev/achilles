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
