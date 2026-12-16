//! A13 org tuples (plan section 4 and 6): an invite of each role writes the org tuples of the
//! role, deactivate revokes them with an outbox row, reactivate restores them, and the backfill
//! covers existing members (invited ones too) but skips a deactivated one and is idempotent.
//! Written by the lead before the build; do not edit to make a test pass.

use achilles_auth::OrgRole;
use achilles_contacts::admin::InviteUserInput;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{Env, insert_member, revoked_outbox_rows, role_text};

/// The relations of the org tuples held by `user` on `org:<org>`, sorted.
async fn org_relations(pool: &PgPool, org: Uuid, user: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT relation FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'org' AND object_id = $1 AND subject_type = 'user' AND subject_id = $2 \
         ORDER BY relation",
    )
    .bind(org)
    .bind(user)
    .fetch_all(pool)
    .await
    .unwrap()
}

fn registry() -> JobRegistry {
    achilles_contacts::register_job_handlers(
        JobRegistry::new(),
        std::sync::Arc::new(achilles_workspace::team_space::PgTeamSpaceProvisioner::new()),
    )
    .unwrap()
}

/// Schedules `contacts.org_member_backfill` for `org` (dedupe `all`) and runs it now.
async fn run_backfill(pool: &PgPool, org: Uuid) {
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at) \
         VALUES ($1, $2, 'contacts.org_member_backfill', 'all', '{\"afterUserId\": null}'::jsonb, now())",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    run_due_jobs_for_org(
        pool,
        &registry(),
        org,
        Some("contacts.org_member_backfill"),
        0,
        100,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn a13_an_invite_of_each_role_writes_the_org_tuples_of_that_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let admin = env.admin_service();
    let caller = env.contacts_caller(&owner);

    for role in [
        OrgRole::Owner,
        OrgRole::Admin,
        OrgRole::Member,
        OrgRole::Guest,
    ] {
        let user = Uuid::now_v7();
        admin
            .invite_user_with_id(
                &caller,
                user,
                InviteUserInput {
                    email: format!("invitee-{}@invite.test", user.simple()),
                    display_name: format!("Invitee {}", role_text(role)),
                    role,
                },
            )
            .await
            .unwrap();
        let expected: Vec<String> = match role {
            OrgRole::Owner => vec!["member".to_owned(), "owner".to_owned()],
            OrgRole::Admin => vec!["admin".to_owned(), "member".to_owned()],
            OrgRole::Member => vec!["member".to_owned()],
            OrgRole::Guest => Vec::new(),
        };
        assert_eq!(
            org_relations(env.pool(), env.org, user).await,
            expected,
            "tuples of a {} invite",
            role_text(role)
        );
    }
    env.finish().await;
}

#[tokio::test]
async fn a13_deactivate_revokes_with_an_outbox_row_and_reactivate_restores() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let member = env.person(OrgRole::Member).await;
    assert_eq!(
        org_relations(env.pool(), env.org, member.id).await,
        vec!["member".to_owned()]
    );

    let revoked_before = revoked_outbox_rows(env.pool(), env.org).await;
    env.admin_service()
        .deactivate_user(&env.contacts_caller(&owner), member.id)
        .await
        .unwrap();
    assert!(
        org_relations(env.pool(), env.org, member.id)
            .await
            .is_empty(),
        "deactivate revokes the org tuples"
    );
    assert_eq!(
        revoked_outbox_rows(env.pool(), env.org).await - revoked_before,
        1,
        "one revoked tuple, one permission.revoked outbox row"
    );

    env.admin_service()
        .reactivate_user(&env.contacts_caller(&owner), member.id)
        .await
        .unwrap();
    assert_eq!(
        org_relations(env.pool(), env.org, member.id).await,
        vec!["member".to_owned()],
        "reactivate restores the tuple"
    );
    env.finish().await;
}

#[tokio::test]
async fn a13_the_backfill_covers_existing_members_skips_deactivated_and_is_idempotent() {
    let env = Env::new().await;
    let pool = env.pool().clone();
    let org = env.org;
    let owner = Uuid::now_v7();
    let active = Uuid::now_v7();
    let deactivated = Uuid::now_v7();
    let invited = Uuid::now_v7();
    insert_member(&pool, org, owner, OrgRole::Owner).await;
    insert_member(&pool, org, active, OrgRole::Member).await;
    insert_member(&pool, org, deactivated, OrgRole::Member).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(deactivated)
        .execute(&pool)
        .await
        .unwrap();
    // An invited member who has not signed in: no password, status invited.
    sqlx::query("INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, 'Invited Person', NULL, 'invited')")
        .bind(invited)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) VALUES ($1, $2, $3, $3, true)")
        .bind(Uuid::now_v7())
        .bind(invited)
        .bind(format!("{}@invite.test", invited.simple()))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(invited)
    .execute(&pool)
    .await
    .unwrap();

    run_backfill(&pool, org).await;
    assert_eq!(
        org_relations(&pool, org, owner).await,
        vec!["member".to_owned(), "owner".to_owned()]
    );
    assert_eq!(
        org_relations(&pool, org, active).await,
        vec!["member".to_owned()]
    );
    assert_eq!(
        org_relations(&pool, org, invited).await,
        vec!["member".to_owned()],
        "an invited member is covered"
    );
    assert!(
        org_relations(&pool, org, deactivated).await.is_empty(),
        "a deactivated member is skipped"
    );

    let granted_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = 'permission.granted'")
            .fetch_one(&pool)
            .await
            .unwrap();
    run_backfill(&pool, org).await;
    let granted_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = 'permission.granted'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        granted_after, granted_before,
        "a second run writes nothing: existing tuples write no audit row"
    );
    env.finish().await;
}
