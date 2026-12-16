//! A1, A2 and A3 at check level, and A15 org delete (plan section 8). A1 and A2 read the
//! company and team Space rules through `check`; A3 covers the private Space; A15 deletes an
//! organization that holds every workspace row.
//! Written by the lead before the build; do not edit to make a test pass.

use achilles_auth::OrgRole;
use achilles_contacts::teams::UpdateTeam;
use achilles_workspace::spaces::SpaceVisibility;
use achilles_workspace::spaces::{DefaultAccess, UpdateSpace};
use sqlx::AssertSqlSafe;
use uuid::Uuid;

use crate::support::{
    Env, check, count_by_id, create_space, create_team, new_space, revoked_outbox_rows, space_ref,
    view_space,
};

#[tokio::test]
async fn a1_company_space_views_for_members_and_manages_for_admins() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let admin = env.person(OrgRole::Admin).await;
    let member = env.person(OrgRole::Member).await;
    let guest = env.person(OrgRole::Guest).await;
    let space = create_space(&env, &owner, view_space("Company handbook")).await;
    let s = space_ref(space.id);

    assert!(
        check(&env, &member, "viewer", &s).await,
        "a member views a company Space"
    );
    assert!(
        !check(&env, &guest, "viewer", &s).await,
        "a guest does not view it"
    );
    assert!(
        check(&env, &owner, "manager", &s).await,
        "the owner manages it"
    );
    assert!(
        check(&env, &admin, "manager", &s).await,
        "an admin manages it"
    );
    assert!(
        !check(&env, &member, "editor", &s).await,
        "a view-only company Space gives a member no edit"
    );

    env.ws
        .update_space(
            &env.caller(&owner),
            space.id,
            UpdateSpace {
                default_access: Some(DefaultAccess::Edit),
                ..UpdateSpace::default()
            },
        )
        .await
        .unwrap();
    assert!(
        check(&env, &member, "editor", &s).await,
        "defaultAccess edit gives members edit with no member row"
    );
    assert_eq!(
        count_by_id(
            env.pool(),
            "SELECT count(*) FROM workspace_space_members WHERE space_id = $1",
            space.id,
        )
        .await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a2_team_space_follows_team_membership_and_the_team_lead() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let admin = env.person(OrgRole::Admin).await;
    let lead = env.person(OrgRole::Member).await;
    let teammate = env.person(OrgRole::Member).await;
    let outsider = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[teammate], false).await;

    let mut input = new_space("Platform", SpaceVisibility::Team);
    input.team_id = Some(team.id);
    let space = create_space(&env, &owner, input).await;
    let s = space_ref(space.id);

    assert!(
        check(&env, &teammate, "viewer", &s).await,
        "a team member views the team Space"
    );
    assert!(
        !check(&env, &outsider, "viewer", &s).await,
        "a non-member does not view it"
    );
    assert!(
        check(&env, &admin, "manager", &s).await,
        "an org admin manages it"
    );
    assert!(
        check(&env, &lead, "manager", &s).await,
        "the team lead manages it"
    );

    let before: String =
        sqlx::query_scalar("SELECT updated_at::text FROM workspace_spaces WHERE id = $1")
            .bind(space.id)
            .fetch_one(env.pool())
            .await
            .unwrap();
    env.team_service()
        .update(
            &env.contacts_caller(&owner),
            team.id,
            UpdateTeam {
                lead_id: Some(Some(teammate.id.to_string())),
                ..UpdateTeam::default()
            },
        )
        .await
        .unwrap();
    assert!(
        check(&env, &teammate, "manager", &s).await,
        "the new lead manages the Space"
    );
    assert!(
        !check(&env, &lead, "manager", &s).await,
        "the old lead loses manage rights"
    );
    let after: String =
        sqlx::query_scalar("SELECT updated_at::text FROM workspace_spaces WHERE id = $1")
            .bind(space.id)
            .fetch_one(env.pool())
            .await
            .unwrap();
    assert_eq!(before, after, "a lead change writes no Space row");
    env.finish().await;
}

#[tokio::test]
async fn a2_leaving_team_visibility_clears_the_team() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let teammate = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[teammate], false).await;

    let mut input = new_space("Platform", SpaceVisibility::Team);
    input.team_id = Some(team.id);
    let space = create_space(&env, &owner, input).await;
    assert!(
        check(&env, &teammate, "viewer", &space_ref(space.id)).await,
        "precondition: a team member views the team Space"
    );

    // Leaving `team` visibility with no teamId in the PATCH clears the team rather than refusing.
    let updated = env
        .ws
        .update_space(
            &env.caller(&owner),
            space.id,
            UpdateSpace {
                visibility: Some(SpaceVisibility::Company),
                ..UpdateSpace::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.visibility, SpaceVisibility::Company);
    assert_eq!(updated.team_id, None, "the Space names no team any more");
    let stored: Option<Uuid> =
        sqlx::query_scalar("SELECT team_id FROM workspace_spaces WHERE id = $1")
            .bind(space.id)
            .fetch_one(env.pool())
            .await
            .unwrap();
    assert_eq!(stored, None, "the stored row names no team");
    env.finish().await;
}

#[tokio::test]
async fn a3_private_space_hides_from_unlisted_org_admins_and_removal_denies_at_once() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let admin = env.person(OrgRole::Admin).await;
    let manager = env.person(OrgRole::Member).await;
    let member = env.person(OrgRole::Member).await;

    let mut input = new_space("Leadership", SpaceVisibility::Private);
    input.manager_ids = vec![manager.id];
    input.member_ids = vec![member.id];
    let space = create_space(&env, &owner, input).await;
    let s = space_ref(space.id);

    assert!(
        !check(&env, &admin, "viewer", &s).await,
        "an org admin who is not listed cannot view"
    );
    assert!(
        !check(&env, &admin, "manager", &s).await,
        "an org admin who is not listed cannot manage"
    );
    assert!(
        check(&env, &manager, "manager", &s).await,
        "a listed manager manages it"
    );
    assert!(
        check(&env, &member, "viewer", &s).await,
        "a listed member views it"
    );

    let revoked_before = revoked_outbox_rows(env.pool(), env.org).await;
    env.ws
        .remove_space_member(&env.caller(&owner), space.id, member.id)
        .await
        .unwrap();
    assert!(
        !check(&env, &member, "viewer", &s).await,
        "removing a private member denies at once"
    );
    assert_eq!(
        revoked_outbox_rows(env.pool(), env.org).await - revoked_before,
        1,
        "removing a private member writes exactly one permission.revoked row"
    );
    env.finish().await;
}

#[tokio::test]
async fn a15_deleting_an_organization_removes_every_workspace_row() {
    let env = Env::new().await;
    let pool = env.pool().clone();
    let org = env.org;
    let owner = Uuid::now_v7();
    let member = Uuid::now_v7();
    crate::support::insert_member(&pool, org, owner, OrgRole::Owner).await;
    crate::support::insert_member(&pool, org, member, OrgRole::Member).await;

    let team = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO teams (id, org_id, handle, name, lead_id, auto_space) VALUES ($1, $2, 'a15-team', 'A15 Team', $3, true)",
    )
    .bind(team)
    .bind(org)
    .bind(member)
    .execute(&pool)
    .await
    .unwrap();

    let space = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_spaces (id, org_id, name, visibility, default_access, team_id, is_team_default, icon, created_by) \
         VALUES ($1, $2, 'Platform', 'team', 'edit', $3, true, 'users', $4)",
    )
    .bind(space)
    .bind(org)
    .bind(team)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE teams SET default_space_id = $1 WHERE id = $2")
        .bind(space)
        .bind(team)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_space_members (id, org_id, space_id, user_id, role, org_admin, added_by) \
         VALUES ($1, $2, $3, $4, 'member', false, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(space)
    .bind(member)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();

    let asset = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) VALUES ($1, $2, 'doc', 'Roadmap', $3, $4)",
    )
    .bind(asset)
    .bind(org)
    .bind(member)
    .bind(space)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) VALUES ($1, $2, 'sheet', 'Budget', $3)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(member)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_asset_stars (id, org_id, user_id, asset_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(owner)
    .bind(asset)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, subject_id, role) \
         VALUES ($1, $2, $3, 'user', $4, 'viewer')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_settings (id, org_id, space_creation_policy) VALUES ($1, $2, 'all_members')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org)
        .execute(&pool)
        .await
        .unwrap();

    for table in [
        "workspace_org_settings",
        "workspace_spaces",
        "workspace_space_members",
        "workspace_assets",
        "workspace_asset_stars",
        "workspace_asset_grants",
        "teams",
    ] {
        let count: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT count(*) FROM {table} WHERE org_id = $1"
        )))
        .bind(org)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            count, 0,
            "{table} kept rows after the organization was deleted"
        );
    }
    env.finish().await;
}
