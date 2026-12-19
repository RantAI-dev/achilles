//! A11 team create rolls back with a failing provisioner, and A12 the team Space backfill
//! (plan section 8): one Space per team, no second run, two concurrent runs, a row held by
//! another transaction, and a team created after deploy skipped.
//! Written by the lead before the build; do not edit to make a test pass.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_contacts::teams::{CreateTeam, TeamService, UpdateTeam};
use achilles_core::team_space::{
    BoxFuture, TeamSpaceError, TeamSpaceProvisioner, TeamSpaceRequest,
};
use achilles_core::workspace_hooks::HookActor;
use achilles_db::jobs::{JobRegistry, run_due_job, run_due_jobs_for_org};
use achilles_workspace::spaces::SpaceVisibility;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::support::{Env, create_space, create_team, new_space};

/// Refuses every Space, so a team create that asks for one must roll back.
struct FailingProvisioner;

impl TeamSpaceProvisioner<PgConnection> for FailingProvisioner {
    fn create_team_space<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _req: &'a TeamSpaceRequest<'a>,
    ) -> BoxFuture<'a, Result<Option<Uuid>, TeamSpaceError>> {
        Box::pin(async {
            Err(TeamSpaceError {
                message: "provisioner refused".to_owned(),
                is_retryable: false,
            })
        })
    }

    fn detach_team_space<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
        _actor: &'a HookActor,
    ) -> BoxFuture<'a, Result<(), TeamSpaceError>> {
        Box::pin(async { Ok(()) })
    }
}

/// The job registry with the contacts handlers and the real Space provisioner, as serve.rs builds it.
fn registry() -> JobRegistry {
    achilles_contacts::register_job_handlers(
        JobRegistry::new(),
        Arc::new(achilles_workspace::team_space::PgTeamSpaceProvisioner::new()),
    )
    .unwrap()
}

/// A team that asked for a Space before Workspace existed: `auto_space` set, no Space yet.
async fn legacy_team(env: &Env, lead: Uuid) -> Uuid {
    let team = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO teams (id, org_id, handle, name, lead_id, auto_space) VALUES ($1, $2, $3, 'Legacy', $4, true)",
    )
    .bind(team)
    .bind(env.org)
    .bind(format!("legacy-{}", team.simple()))
    .bind(lead)
    .execute(env.pool())
    .await
    .unwrap();
    team
}

/// Schedules one `contacts.team_space_backfill` row that is due now. A `None` dedupe key lets
/// several rows run at once, which the concurrency test needs.
async fn schedule_backfill(pool: &PgPool, org: Uuid, dedupe: Option<&str>) {
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at) \
         VALUES ($1, $2, 'contacts.team_space_backfill', $3, '{}'::jsonb, now())",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(dedupe)
    .execute(pool)
    .await
    .unwrap();
}

async fn spaces_of_team(pool: &PgPool, team: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_spaces WHERE team_id = $1")
        .bind(team)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a11_a_failing_provisioner_rolls_the_team_back() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let service = TeamService::new(env.pool().clone(), env.perm.clone())
        .with_space_provisioner(Arc::new(FailingProvisioner));

    let result = service
        .create(
            &env.contacts_caller(&owner),
            CreateTeam {
                handle: "rollback-team".to_owned(),
                name: "Rollback".to_owned(),
                description: String::new(),
                lead_id: lead.id.to_string(),
                member_ids: Vec::new(),
                auto_space: true,
            },
        )
        .await;
    assert!(
        result.is_err(),
        "a failing provisioner fails the team create"
    );

    let teams: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM teams WHERE org_id = $1 AND handle = 'rollback-team'",
    )
    .bind(env.org)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(teams, 0, "the team row rolled back with the failed Space");
    env.finish().await;
}

#[tokio::test]
async fn a11_auto_space_false_leaves_the_default_space_null() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    assert_eq!(
        team.default_space_id, None,
        "autoSpace false creates no Space"
    );
    assert_eq!(spaces_of_team(env.pool(), team.id).await, 0);
    env.finish().await;
}

#[tokio::test]
async fn a11_auto_space_does_not_adopt_a_hand_made_team_space() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    // A lead's hand-made Space for the team: a team Space, not the team's default.
    let mut hand_made_input = new_space("Hand made", SpaceVisibility::Team);
    hand_made_input.team_id = Some(team.id);
    let hand_made = create_space(&env, &owner, hand_made_input).await;

    let updated = env
        .team_service()
        .update(
            &env.contacts_caller(&owner),
            team.id,
            UpdateTeam {
                auto_space: Some(Some(true)),
                ..UpdateTeam::default()
            },
        )
        .await
        .unwrap();

    let default_space_id = updated
        .default_space_id
        .expect("turning autoSpace on gives the team its default Space");
    assert_ne!(
        default_space_id, hand_made.id,
        "the hand-made team Space is not adopted as the default"
    );
    let is_default: bool =
        sqlx::query_scalar("SELECT is_team_default FROM workspace_spaces WHERE id = $1")
            .bind(default_space_id)
            .fetch_one(env.pool())
            .await
            .unwrap();
    assert!(is_default, "the new Space is the team default");
    let (hand_made_default, hand_made_team, hand_made_name): (bool, Option<Uuid>, String) =
        sqlx::query_as("SELECT is_team_default, team_id, name FROM workspace_spaces WHERE id = $1")
            .bind(hand_made.id)
            .fetch_one(env.pool())
            .await
            .unwrap();
    assert!(
        !hand_made_default,
        "the hand-made Space stays out of the default"
    );
    assert_eq!(
        hand_made_team,
        Some(team.id),
        "the hand-made Space keeps its team"
    );
    assert_eq!(
        hand_made_name, "Hand made",
        "the hand-made Space is unchanged"
    );
    assert_eq!(
        spaces_of_team(env.pool(), team.id).await,
        2,
        "the team has the hand-made Space and its default"
    );
    env.finish().await;
}

/// Arms a one-shot trigger that ends the caller's backend (`57P01`) when the guarded
/// statement runs, so the statement under test fails on a dead connection for real.
/// The marker row is consumed by the first firing, so a retry runs clean.
async fn arm_backend_kill(pool: &PgPool, slug: &str, trigger_sql: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE TABLE kill_marker_{slug} (x int);
         INSERT INTO kill_marker_{slug} VALUES (1);
         CREATE FUNCTION kill_once_{slug}() RETURNS trigger AS $fn$
         BEGIN
             IF EXISTS (SELECT 1 FROM kill_marker_{slug}) THEN
                 DELETE FROM kill_marker_{slug};
                 PERFORM pg_terminate_backend(pg_backend_pid(), 5000);
             END IF;
             IF TG_OP = 'DELETE' THEN
                 RETURN OLD;
             END IF;
             RETURN NEW;
         END $fn$ LANGUAGE plpgsql;
         {trigger_sql}"
    )))
    .execute(pool)
    .await
    .unwrap();
}

fn hook_actor(user_id: Uuid) -> HookActor {
    HookActor {
        user_id: Some(user_id),
        is_guest: false,
        request_id: None,
    }
}

/// Creates one team Space through the real provisioner in a committed transaction,
/// returning the Space id.
async fn provisioned_space(env: &Env, team: Uuid, actor: &HookActor) -> Uuid {
    let provisioner = achilles_workspace::team_space::PgTeamSpaceProvisioner::new();
    let mut tx = env.pool().begin().await.unwrap();
    let space_id = provisioner
        .create_team_space(
            &mut tx,
            &TeamSpaceRequest {
                org_id: env.org,
                team_id: team,
                team_name: "Team",
                actor,
            },
        )
        .await
        .unwrap()
        .expect("the provisioner creates the Space");
    tx.commit().await.unwrap();
    space_id
}

#[tokio::test]
async fn a_failover_during_the_create_tuple_write_is_retryable_through_the_real_path() {
    let env = Env::new().await;
    let lead = env.person(OrgRole::Member).await;
    let team = legacy_team(&env, lead.id).await;
    arm_backend_kill(
        env.pool(),
        "create_tuples",
        "CREATE TRIGGER kill_create_tuples AFTER INSERT ON permission_tuples \
         FOR EACH ROW \
         WHEN (NEW.object_type = 'space') EXECUTE FUNCTION kill_once_create_tuples()",
    )
    .await;

    let provisioner = achilles_workspace::team_space::PgTeamSpaceProvisioner::new();
    let actor = hook_actor(lead.id);
    let mut tx = env.pool().begin().await.unwrap();
    let err = provisioner
        .create_team_space(
            &mut tx,
            &TeamSpaceRequest {
                org_id: env.org,
                team_id: team,
                team_name: "Team",
                actor: &actor,
            },
        )
        .await
        .unwrap_err();
    assert!(
        err.is_retryable,
        "a failover during the tuple write is retryable: {err:?}"
    );
    assert_eq!(
        err.message, "writing the Space tuples failed",
        "the classification came from the tuple write site, not a neighbouring statement"
    );
    drop(tx);
    env.finish().await;
}

#[tokio::test]
async fn a_failover_during_the_create_audit_write_is_retryable_through_the_real_path() {
    let env = Env::new().await;
    let lead = env.person(OrgRole::Member).await;
    let team = legacy_team(&env, lead.id).await;
    arm_backend_kill(
        env.pool(),
        "create_audit",
        "CREATE TRIGGER kill_create_audit AFTER INSERT ON audit_logs \
         FOR EACH ROW \
         WHEN (NEW.action = 'workspace.space_created') EXECUTE FUNCTION kill_once_create_audit()",
    )
    .await;

    let provisioner = achilles_workspace::team_space::PgTeamSpaceProvisioner::new();
    let actor = hook_actor(lead.id);
    let mut tx = env.pool().begin().await.unwrap();
    let err = provisioner
        .create_team_space(
            &mut tx,
            &TeamSpaceRequest {
                org_id: env.org,
                team_id: team,
                team_name: "Team",
                actor: &actor,
            },
        )
        .await
        .unwrap_err();
    assert!(
        err.is_retryable,
        "a failover during the audit write is retryable: {err:?}"
    );
    assert_eq!(
        err.message, "auditing the Space create failed",
        "the classification came from the audit write site, not a neighbouring statement"
    );
    drop(tx);
    env.finish().await;
}

#[tokio::test]
async fn a_failover_during_the_detach_tuple_delete_is_retryable_through_the_real_path() {
    let env = Env::new().await;
    let lead = env.person(OrgRole::Member).await;
    let team = legacy_team(&env, lead.id).await;
    let actor = hook_actor(lead.id);
    provisioned_space(&env, team, &actor).await;
    arm_backend_kill(
        env.pool(),
        "detach_tuples",
        "CREATE TRIGGER kill_detach_tuples AFTER DELETE ON permission_tuples \
         FOR EACH ROW \
         WHEN (OLD.object_type = 'space') EXECUTE FUNCTION kill_once_detach_tuples()",
    )
    .await;

    let provisioner = achilles_workspace::team_space::PgTeamSpaceProvisioner::new();
    let mut tx = env.pool().begin().await.unwrap();
    let err = provisioner
        .detach_team_space(&mut tx, env.org, team, &actor)
        .await
        .unwrap_err();
    assert!(
        err.is_retryable,
        "a failover during the tuple delete is retryable: {err:?}"
    );
    assert_eq!(
        err.message, "deleting the Space tuples failed",
        "the classification came from the tuple delete site, not a neighbouring statement"
    );
    drop(tx);
    env.finish().await;
}

#[tokio::test]
async fn a_failover_during_the_detach_audit_write_is_retryable_through_the_real_path() {
    let env = Env::new().await;
    let lead = env.person(OrgRole::Member).await;
    let team = legacy_team(&env, lead.id).await;
    let actor = hook_actor(lead.id);
    provisioned_space(&env, team, &actor).await;
    arm_backend_kill(
        env.pool(),
        "detach_audit",
        "CREATE TRIGGER kill_detach_audit AFTER INSERT ON audit_logs \
         FOR EACH ROW \
         WHEN (NEW.action = 'workspace.space_team_detached') EXECUTE FUNCTION kill_once_detach_audit()",
    )
    .await;

    let provisioner = achilles_workspace::team_space::PgTeamSpaceProvisioner::new();
    let mut tx = env.pool().begin().await.unwrap();
    let err = provisioner
        .detach_team_space(&mut tx, env.org, team, &actor)
        .await
        .unwrap_err();
    assert!(
        err.is_retryable,
        "a failover during the audit write is retryable: {err:?}"
    );
    assert_eq!(
        err.message, "auditing the Space detach failed",
        "the classification came from the audit write site, not a neighbouring statement"
    );
    drop(tx);
    env.finish().await;
}

#[tokio::test]
async fn a12_the_backfill_gives_each_legacy_team_one_space_and_a_second_run_creates_none() {
    let env = Env::new().await;
    let lead = env.person(OrgRole::Member).await;
    let first = legacy_team(&env, lead.id).await;
    let second = legacy_team(&env, lead.id).await;
    let registry = registry();

    schedule_backfill(env.pool(), env.org, Some("all")).await;
    run_due_jobs_for_org(
        env.pool(),
        &registry,
        env.org,
        Some("contacts.team_space_backfill"),
        0,
        100,
    )
    .await
    .unwrap();
    assert_eq!(spaces_of_team(env.pool(), first).await, 1);
    assert_eq!(spaces_of_team(env.pool(), second).await, 1);

    schedule_backfill(env.pool(), env.org, Some("all")).await;
    run_due_jobs_for_org(
        env.pool(),
        &registry,
        env.org,
        Some("contacts.team_space_backfill"),
        0,
        100,
    )
    .await
    .unwrap();
    assert_eq!(
        spaces_of_team(env.pool(), first).await,
        1,
        "a second run creates no Space"
    );
    assert_eq!(
        spaces_of_team(env.pool(), second).await,
        1,
        "a second run creates no Space"
    );
    env.finish().await;
}

#[tokio::test]
async fn a12_two_concurrent_runs_create_one_space_per_team() {
    let env = Env::new().await;
    let lead = env.person(OrgRole::Member).await;
    let team = legacy_team(&env, lead.id).await;
    let registry = registry();

    // Two due rows with no dedupe key, so two runs claim one each and contend for the team row.
    schedule_backfill(env.pool(), env.org, None).await;
    schedule_backfill(env.pool(), env.org, None).await;
    let (a, b) = tokio::join!(
        run_due_job(env.pool(), &registry),
        run_due_job(env.pool(), &registry)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(
        spaces_of_team(env.pool(), team).await,
        1,
        "concurrent runs make one Space"
    );
    env.finish().await;
}

#[tokio::test]
async fn a12_a_run_waits_for_a_team_row_held_by_another_transaction() {
    let env = Env::new().await;
    let lead = env.person(OrgRole::Member).await;
    let team = legacy_team(&env, lead.id).await;
    let registry = registry();

    let mut holder = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM teams WHERE id = $1 FOR UPDATE")
        .bind(team)
        .execute(&mut *holder)
        .await
        .unwrap();

    schedule_backfill(env.pool(), env.org, Some("all")).await;
    let pool = env.pool().clone();
    let runner = registry.clone();
    let run = tokio::spawn(async move { run_due_job(&pool, &runner).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !run.is_finished(),
        "the run waits while another transaction holds the team row"
    );

    holder.rollback().await.unwrap();
    run.await.unwrap().unwrap();
    assert_eq!(
        spaces_of_team(env.pool(), team).await,
        1,
        "the run creates the Space after the lock is released"
    );
    env.finish().await;
}

#[tokio::test]
async fn a12_a_team_created_after_deploy_is_skipped_by_the_backfill() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], true).await;
    assert!(
        team.default_space_id.is_some(),
        "a team created after deploy gets its Space at create"
    );
    assert_eq!(spaces_of_team(env.pool(), team.id).await, 1);

    schedule_backfill(env.pool(), env.org, Some("all")).await;
    run_due_jobs_for_org(
        env.pool(),
        &registry(),
        env.org,
        Some("contacts.team_space_backfill"),
        0,
        100,
    )
    .await
    .unwrap();
    assert_eq!(
        spaces_of_team(env.pool(), team.id).await,
        1,
        "the backfill skips a team that has its Space"
    );
    env.finish().await;
}
