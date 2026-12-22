//! W4-28: `PATCH /v1/teams/{teamId}` takes `defaultSpaceId` (absent leaves it, `null`
//! clears it, an id links that Space). Owners and admins only; a valid Space is in the
//! same organization and is `company` or this team's `team` Space; every other Space
//! gives the same `400` at `/defaultSpaceId` so a hidden Space is never revealed.

use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_contacts::ContactsError;
use achilles_contacts::teams::UpdateTeam;
use achilles_core::meetings::BoxFuture;
use achilles_core::team_events::{TeamEventsError, TeamEventsRemoval};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::support::{Env, create_space, create_team, new_space};

/// No calendar events: team deletion only exercises the Space detach here.
struct NoEvents;

impl TeamEventsRemoval<PgConnection> for NoEvents {
    fn lock_team_events<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async { Ok(()) })
    }

    fn remove_team_events<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async { Ok(()) })
    }
}

fn patch_default(id: Option<String>) -> UpdateTeam {
    UpdateTeam {
        default_space_id: Some(id),
        ..UpdateTeam::default()
    }
}

fn patch_auto_default(auto: bool, id: Option<String>) -> UpdateTeam {
    UpdateTeam {
        auto_space: Some(Some(auto)),
        default_space_id: Some(id),
        ..UpdateTeam::default()
    }
}

async fn is_default(pool: &PgPool, space: Uuid) -> bool {
    sqlx::query_scalar("SELECT is_team_default FROM workspace_spaces WHERE id = $1")
        .bind(space)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn spaces_of_team(pool: &PgPool, team: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_spaces WHERE team_id = $1")
        .bind(team)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The one field error every refused Space must share, so nothing about a hidden
/// Space (missing, foreign, private, another team's) is revealed by the answer.
fn assert_hidden_space_error(err: ContactsError) -> String {
    match err {
        ContactsError::Invalid(errors) => {
            assert_eq!(errors.len(), 1, "one field error: {errors:?}");
            assert_eq!(errors[0].field, "/defaultSpaceId");
            assert_eq!(errors[0].code, "invalid");
            errors[0].message.clone()
        }
        other => panic!("expected Invalid, got {other:?}"),
    }
}

#[tokio::test]
async fn linking_a_company_space_sets_the_default_flag_and_names_the_field_in_the_audit() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let company = create_space(
        &env,
        &owner,
        new_space(
            "Company",
            achilles_workspace::spaces::SpaceVisibility::Company,
        ),
    )
    .await;
    assert!(!is_default(env.pool(), company.id).await);

    let updated = env
        .team_service()
        .update(
            &env.contacts_caller(&owner),
            team.id,
            patch_default(Some(company.id.to_string())),
        )
        .await
        .unwrap();
    assert_eq!(updated.default_space_id, Some(company.id));
    assert!(
        is_default(env.pool(), company.id).await,
        "the linked Space is the team default"
    );

    let fields: serde_json::Value = sqlx::query_scalar(
        "SELECT metadata FROM audit_logs WHERE action = 'team.updated' AND object_id = $1 \
         ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(team.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(
        fields["fields"],
        serde_json::json!(["defaultSpaceId"]),
        "the audit names the field: {fields}"
    );
    env.finish().await;
}

#[tokio::test]
async fn linking_this_teams_own_team_space_is_allowed_and_absent_leaves_it() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let mut input = new_space("Ours", achilles_workspace::spaces::SpaceVisibility::Team);
    input.team_id = Some(team.id);
    let ours = create_space(&env, &owner, input).await;

    let updated = env
        .team_service()
        .update(
            &env.contacts_caller(&owner),
            team.id,
            patch_default(Some(ours.id.to_string())),
        )
        .await
        .unwrap();
    assert_eq!(updated.default_space_id, Some(ours.id));
    assert!(is_default(env.pool(), ours.id).await);

    // A rename that repeats the link it already has leaves the Space's own row alone.
    let updated_at = |id: Uuid| {
        sqlx::query_scalar::<_, String>(
            "SELECT updated_at::text FROM workspace_spaces WHERE id = $1",
        )
        .bind(id)
        .fetch_one(env.pool())
    };
    let before = updated_at(ours.id).await.unwrap();
    env.team_service()
        .update(
            &env.contacts_caller(&owner),
            team.id,
            UpdateTeam {
                name: Some(Some("Same link".to_owned())),
                ..patch_default(Some(ours.id.to_string()))
            },
        )
        .await
        .unwrap();
    assert_eq!(updated_at(ours.id).await.unwrap(), before);

    // Absent leaves it: a rename does not touch the link.
    let renamed = env
        .team_service()
        .update(
            &env.contacts_caller(&owner),
            team.id,
            UpdateTeam {
                name: Some(Some("Renamed".to_owned())),
                ..UpdateTeam::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(renamed.default_space_id, Some(ours.id));
    env.finish().await;
}

#[tokio::test]
async fn missing_foreign_private_and_other_team_spaces_get_the_same_error() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let other_team = create_team(&env, &owner, &lead, &[], false).await;

    let private = create_space(
        &env,
        &owner,
        new_space("Mine", achilles_workspace::spaces::SpaceVisibility::Private),
    )
    .await;
    let mut other_input = new_space("Theirs", achilles_workspace::spaces::SpaceVisibility::Team);
    other_input.team_id = Some(other_team.id);
    let theirs = create_space(&env, &owner, other_input).await;

    // A Space of another organization, by raw SQL (the service cannot reach it).
    let foreign_org = Uuid::now_v7();
    let foreign = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Foreign')")
        .bind(foreign_org)
        .execute(env.pool())
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_spaces (id, org_id, name, visibility, default_access, icon) \
         VALUES ($1, $2, 'Foreign', 'company', 'view', 'book')",
    )
    .bind(foreign)
    .bind(foreign_org)
    .execute(env.pool())
    .await
    .unwrap();

    let cases = [
        Uuid::now_v7().to_string(),
        foreign.to_string(),
        private.id.to_string(),
        theirs.id.to_string(),
        "not-a-uuid".to_owned(),
    ];
    let mut messages = Vec::new();
    for case in cases {
        let err = env
            .team_service()
            .update(
                &env.contacts_caller(&owner),
                team.id,
                patch_default(Some(case)),
            )
            .await
            .unwrap_err();
        messages.push(assert_hidden_space_error(err));
    }
    assert!(
        messages.iter().all(|m| m == &messages[0]),
        "every hidden Space gives the same message: {messages:?}"
    );
    let after = env
        .team_service()
        .get(&env.contacts_caller(&owner), team.id)
        .await
        .unwrap();
    assert_eq!(after.default_space_id, None, "nothing was linked");
    env.finish().await;
}

#[tokio::test]
async fn only_owners_and_admins_may_set_the_default_space() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let admin = env.person(OrgRole::Admin).await;
    let lead = env.person(OrgRole::Member).await;
    let member = env.person(OrgRole::Member).await;
    let guest = env.person(OrgRole::Guest).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let company = create_space(
        &env,
        &owner,
        new_space(
            "Company",
            achilles_workspace::spaces::SpaceVisibility::Company,
        ),
    )
    .await;

    for caller in [&lead, &member, &guest] {
        let err = env
            .team_service()
            .update(
                &env.contacts_caller(caller),
                team.id,
                patch_default(Some(company.id.to_string())),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, ContactsError::PermissionDenied),
            "non-admin caller refused with 403, got {err:?}"
        );
    }
    env.team_service()
        .update(
            &env.contacts_caller(&admin),
            team.id,
            patch_default(Some(company.id.to_string())),
        )
        .await
        .unwrap();
    env.finish().await;
}

#[tokio::test]
async fn clearing_with_null_and_switching_spaces_recompute_both_flags() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let one = create_space(
        &env,
        &owner,
        new_space("One", achilles_workspace::spaces::SpaceVisibility::Company),
    )
    .await;
    let two = create_space(
        &env,
        &owner,
        new_space("Two", achilles_workspace::spaces::SpaceVisibility::Company),
    )
    .await;
    let svc = env.team_service();
    svc.update(
        &env.contacts_caller(&owner),
        team.id,
        patch_default(Some(one.id.to_string())),
    )
    .await
    .unwrap();

    // Switching moves the flag.
    svc.update(
        &env.contacts_caller(&owner),
        team.id,
        patch_default(Some(two.id.to_string())),
    )
    .await
    .unwrap();
    assert!(
        !is_default(env.pool(), one.id).await,
        "the old Space loses the flag"
    );
    assert!(
        is_default(env.pool(), two.id).await,
        "the new Space gains it"
    );

    // Clearing drops it.
    let cleared = svc
        .update(&env.contacts_caller(&owner), team.id, patch_default(None))
        .await
        .unwrap();
    assert_eq!(cleared.default_space_id, None);
    assert!(!is_default(env.pool(), two.id).await);
    env.finish().await;
}

#[tokio::test]
async fn two_teams_sharing_a_company_space_keep_the_flag_until_the_last_one_leaves() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let first = create_team(&env, &owner, &lead, &[], false).await;
    let second = create_team(&env, &owner, &lead, &[], false).await;
    let company = create_space(
        &env,
        &owner,
        new_space(
            "Shared",
            achilles_workspace::spaces::SpaceVisibility::Company,
        ),
    )
    .await;
    let svc = env.team_service();
    for team in [&first, &second] {
        svc.update(
            &env.contacts_caller(&owner),
            team.id,
            patch_default(Some(company.id.to_string())),
        )
        .await
        .unwrap();
    }
    assert!(is_default(env.pool(), company.id).await);

    svc.update(&env.contacts_caller(&owner), first.id, patch_default(None))
        .await
        .unwrap();
    assert!(
        is_default(env.pool(), company.id).await,
        "the other team still points here, so the flag stays"
    );

    // Deleting the last pointing team clears it.
    svc.delete(&env.contacts_caller(&owner), second.id, &NoEvents)
        .await
        .unwrap();
    assert!(
        !is_default(env.pool(), company.id).await,
        "no team points here after the delete"
    );
    env.finish().await;
}

#[tokio::test]
async fn a_linked_space_refuses_a_change_of_visibility_or_team() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let other = create_team(&env, &owner, &lead, &[], false).await;
    let mut input = new_space("Ours", achilles_workspace::spaces::SpaceVisibility::Team);
    input.team_id = Some(team.id);
    let ours = create_space(&env, &owner, input).await;
    env.team_service()
        .update(
            &env.contacts_caller(&owner),
            team.id,
            patch_default(Some(ours.id.to_string())),
        )
        .await
        .unwrap();

    let to_private = env
        .ws
        .update_space(
            &env.caller(&owner),
            ours.id,
            achilles_workspace::spaces::UpdateSpace {
                visibility: Some(achilles_workspace::spaces::SpaceVisibility::Private),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(
        matches!(to_private, achilles_workspace::WorkspaceError::Conflict(_)),
        "a linked Space refuses a visibility change with 409, got {to_private:?}"
    );
    let to_other_team = env
        .ws
        .update_space(
            &env.caller(&owner),
            ours.id,
            achilles_workspace::spaces::UpdateSpace {
                team_id: Some(Some(other.id)),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(
        matches!(
            to_other_team,
            achilles_workspace::WorkspaceError::Conflict(_)
        ),
        "a linked Space refuses a team change with 409, got {to_other_team:?}"
    );
    env.finish().await;
}

#[tokio::test]
async fn null_while_auto_space_turns_on_is_400_and_an_id_skips_the_automatic_space() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let company = create_space(
        &env,
        &owner,
        new_space(
            "Company",
            achilles_workspace::spaces::SpaceVisibility::Company,
        ),
    )
    .await;
    let svc = env.team_service();

    let err = svc
        .update(
            &env.contacts_caller(&owner),
            team.id,
            patch_auto_default(true, None),
        )
        .await
        .unwrap_err();
    match &err {
        ContactsError::Invalid(errors) => {
            assert!(
                errors.iter().any(|e| e.field == "/defaultSpaceId"),
                "{errors:?}"
            )
        }
        other => panic!("expected Invalid, got {other:?}"),
    }

    // An id in the same call links it and skips the automatic Space.
    let linked = svc
        .update(
            &env.contacts_caller(&owner),
            team.id,
            patch_auto_default(true, Some(company.id.to_string())),
        )
        .await
        .unwrap();
    assert_eq!(linked.default_space_id, Some(company.id));
    assert!(linked.auto_space);
    assert_eq!(
        spaces_of_team(env.pool(), team.id).await,
        0,
        "no automatic Space was made"
    );
    assert!(is_default(env.pool(), company.id).await);
    env.finish().await;
}

#[tokio::test]
async fn turning_auto_space_on_with_a_default_already_linked_creates_no_automatic_space() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let company = create_space(
        &env,
        &owner,
        new_space(
            "Company",
            achilles_workspace::spaces::SpaceVisibility::Company,
        ),
    )
    .await;
    let svc = env.team_service();
    svc.update(
        &env.contacts_caller(&owner),
        team.id,
        patch_default(Some(company.id.to_string())),
    )
    .await
    .unwrap();

    let updated = svc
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
    assert_eq!(
        updated.default_space_id,
        Some(company.id),
        "the link is kept"
    );
    assert_eq!(
        spaces_of_team(env.pool(), team.id).await,
        0,
        "no automatic Space was made"
    );
    env.finish().await;
}

/// Links a Space while its visibility changes at the same moment: the update waits
/// for the Space lock, then reads the new visibility and refuses.
#[tokio::test]
async fn linking_waits_for_the_space_lock_and_then_refuses_the_new_visibility() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let company = create_space(
        &env,
        &owner,
        new_space(
            "Company",
            achilles_workspace::spaces::SpaceVisibility::Company,
        ),
    )
    .await;

    let mut holder = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE")
        .bind(env.org)
        .bind(company.id)
        .execute(&mut *holder)
        .await
        .unwrap();

    let service = env.team_service();
    let caller = env.contacts_caller(&owner);
    let space_id = company.id.to_string();
    let mut link = tokio::spawn(async move {
        service
            .update(&caller, team.id, patch_default(Some(space_id)))
            .await
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!link.is_finished(), "the link waits behind the Space lock");

    sqlx::query("UPDATE workspace_spaces SET visibility = 'private' WHERE id = $1")
        .bind(company.id)
        .execute(&mut *holder)
        .await
        .unwrap();
    holder.commit().await.unwrap();

    let err = (&mut link).await.unwrap().unwrap_err();
    assert_hidden_space_error(err);
    let after = env
        .team_service()
        .get(&env.contacts_caller(&owner), team.id)
        .await
        .unwrap();
    assert_eq!(
        after.default_space_id, None,
        "the made-private Space was not linked"
    );
    assert!(!is_default(env.pool(), company.id).await);
    env.finish().await;
}

/// A hidden Space is refused from an unlocked read first: another connection holding
/// the private Space's row lock must not make the PATCH wait, or answer differently.
#[tokio::test]
async fn a_hidden_space_is_refused_without_waiting_for_its_lock() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let private = create_space(
        &env,
        &owner,
        new_space("Mine", achilles_workspace::spaces::SpaceVisibility::Private),
    )
    .await;

    let mut holder = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE")
        .bind(env.org)
        .bind(private.id)
        .execute(&mut *holder)
        .await
        .unwrap();

    let service = env.team_service();
    let caller = env.contacts_caller(&owner);
    let space_id = private.id.to_string();
    let started = std::time::Instant::now();
    let answer = tokio::time::timeout(
        Duration::from_secs(5),
        service.update(&caller, team.id, patch_default(Some(space_id))),
    )
    .await
    .expect("the refusal must not wait for the held Space lock");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "answered at once, took {:?}",
        started.elapsed()
    );
    assert_hidden_space_error(answer.unwrap_err());
    holder.rollback().await.unwrap();
    env.finish().await;
}

/// A Space update that names a team takes that team row (KEY SHARE) before the Space
/// lock, the canonical teams-before-Spaces order, so it cannot deadlock against a
/// transaction holding the team lock and reaching for the Space (the team PATCH).
#[tokio::test]
async fn moving_a_space_to_a_team_never_deadlocks_against_the_team_lock() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    for round in 0..20 {
        let from = create_team(&env, &owner, &lead, &[], false).await;
        let to = create_team(&env, &owner, &lead, &[], false).await;
        let mut input = new_space("Mover", achilles_workspace::spaces::SpaceVisibility::Team);
        input.team_id = Some(from.id);
        let space = create_space(&env, &owner, input).await;

        let mut holder = env.pool().begin().await.unwrap();
        sqlx::query("SELECT id FROM teams WHERE org_id = $1 AND id = $2 FOR UPDATE")
            .bind(env.org)
            .bind(to.id)
            .execute(&mut *holder)
            .await
            .unwrap();

        let ws = env.ws.clone();
        let caller = env.caller(&owner);
        let mut moving = tokio::spawn(async move {
            ws.update_space(
                &caller,
                space.id,
                achilles_workspace::spaces::UpdateSpace {
                    team_id: Some(Some(to.id)),
                    ..Default::default()
                },
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(
            !moving.is_finished(),
            "round {round}: the move waits behind the team lock, holding no Space lock"
        );

        // The holder now reaches for the Space: with the canonical order it gets it at
        // once; reversed, the two wait on each other until PostgreSQL deadlocks one.
        tokio::time::timeout(
            Duration::from_secs(5),
            sqlx::query(
                "SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE",
            )
            .bind(env.org)
            .bind(space.id)
            .execute(&mut *holder),
        )
        .await
        .expect("round {round}: the team holder takes the Space without deadlock")
        .unwrap();
        holder.commit().await.unwrap();

        let moved = tokio::time::timeout(Duration::from_secs(10), &mut moving)
            .await
            .expect("round {round}: the move finishes after the holder commits")
            .unwrap()
            .unwrap_or_else(|err| panic!("round {round}: the move failed: {err:?}"));
        assert_eq!(moved.team_id, Some(to.id), "round {round}");
    }
    env.finish().await;
}

/// Naming a team that does not exist keeps the Space PATCH field error it has today.
#[tokio::test]
async fn naming_a_missing_team_keeps_the_space_field_error() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;
    let mut input = new_space("Ours", achilles_workspace::spaces::SpaceVisibility::Team);
    input.team_id = Some(team.id);
    let ours = create_space(&env, &owner, input).await;

    let err = env
        .ws
        .update_space(
            &env.caller(&owner),
            ours.id,
            achilles_workspace::spaces::UpdateSpace {
                team_id: Some(Some(Uuid::now_v7())),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    match err {
        achilles_workspace::WorkspaceError::Invalid(errors) => {
            assert_eq!(errors.len(), 1, "{errors:?}");
            assert_eq!(errors[0].field, "/teamId");
            assert_eq!(errors[0].message, "That team does not exist.");
        }
        other => panic!("expected the /teamId field error, got {other:?}"),
    }
    env.finish().await;
}

/// A COMMIT that lands but whose response is lost, deterministically, through the
/// service's commit seam: the PATCH answers `CommitUnknown` at once, is never rerun,
/// and leaves exactly one automatic Space and one `team.updated` audit row behind.
#[tokio::test]
async fn a_lost_commit_response_is_commit_unknown_and_the_request_is_never_rerun() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use achilles_contacts::teams::TeamService;
    use achilles_workspace::team_space::PgTeamSpaceProvisioner;

    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let team = create_team(&env, &owner, &lead, &[], false).await;

    let commits = Arc::new(AtomicUsize::new(0));
    let seam_commits = commits.clone();
    let service = TeamService::new(env.pool().clone(), env.perm.clone())
        .with_space_provisioner(Arc::new(PgTeamSpaceProvisioner::new()))
        .with_commit_seam_for_test(Arc::new(move |tx| {
            let seam_commits = seam_commits.clone();
            Box::pin(async move {
                seam_commits.fetch_add(1, Ordering::SeqCst);
                tx.commit().await?;
                Err(sqlx::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "commit response lost",
                )))
            })
        }));

    let request = UpdateTeam {
        auto_space: Some(Some(true)),
        ..UpdateTeam::default()
    };
    let err = service
        .update(&env.contacts_caller(&owner), team.id, request.clone())
        .await
        .unwrap_err();
    assert!(
        matches!(err, ContactsError::CommitUnknown(_)),
        "a lost COMMIT answer is CommitUnknown, got {err:?}"
    );
    assert_eq!(
        commits.load(Ordering::SeqCst),
        1,
        "the request ran once: a CommitUnknown is never rerun"
    );

    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE action = 'team.updated' AND object_id = $1",
    )
    .bind(team.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(
        spaces_of_team(env.pool(), team.id).await,
        1,
        "one automatic Space"
    );
    assert_eq!(audits, 1, "one team.updated audit row");

    let fields: serde_json::Value = sqlx::query_scalar(
        "SELECT metadata FROM audit_logs WHERE action = 'team.updated' AND object_id = $1",
    )
    .bind(team.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(
        fields["fields"],
        serde_json::json!(["autoSpace", "defaultSpaceId"]),
        "the audit names the link the automatic Space made"
    );

    // Repeating the same request finds the link already made and adds nothing.
    let repeated = env
        .team_service()
        .update(&env.contacts_caller(&owner), team.id, request)
        .await
        .unwrap();
    assert!(repeated.default_space_id.is_some());
    assert_eq!(
        spaces_of_team(env.pool(), team.id).await,
        1,
        "still one automatic Space"
    );
    let audits_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE action = 'team.updated' AND object_id = $1",
    )
    .bind(team.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(audits_after, 1, "still one audit row");
    env.finish().await;
}
