//! A removed member's remaining direct grants (W4-23): the Space manager's list and
//! remove-all over the grants that outlived the membership, their bounds, the audit and
//! revoke rows of the single-removal path, and the races against grant creation, trash
//! and moves.

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::{AssetRole, CreateAssetInput, CreateGrant, GrantTarget};
use achilles_workspace::spaces::{CreateSpace, SpaceMemberRole, SpaceVisibility};
use uuid::Uuid;

use crate::support::{
    Env, Person, asset_ref, check, create_space, insert_member_with_email, new_space,
    revoked_outbox_rows, write_org_tuples,
};

/// A person of the env's org with the primary email `<name>@remaining.test`, and that email.
async fn named(env: &Env, role: OrgRole, name: &str) -> (Person, String) {
    let id = Uuid::now_v7();
    let email = format!("{name}@remaining.test");
    insert_member_with_email(env.pool(), env.org, id, role, &email).await;
    write_org_tuples(env.pool(), env.org, id, role).await;
    (Person { id, role }, email)
}

/// A document `caller` creates, in My Drive or in `space_id`; returns its id.
async fn new_doc(env: &Env, caller: &Person, title: &str, space_id: Option<Uuid>) -> Uuid {
    env.ws
        .create_asset(
            &env.caller(caller),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: title.to_owned(),
                space_id,
            },
        )
        .await
        .unwrap()
        .id
}

/// Grants `role` on `asset_id` to the person behind `email`, as `caller`, unnotified.
async fn share(env: &Env, caller: &Person, asset_id: Uuid, email: &str, role: AssetRole) -> Uuid {
    env.ws
        .create_grant(
            &env.caller(caller),
            asset_id,
            CreateGrant {
                target: GrantTarget::Email(email.to_owned()),
                role,
                notify: false,
            },
        )
        .await
        .unwrap()
        .grant
        .id
}

/// A private Space managed by `manager` with `member` on its member rows.
async fn private_space(env: &Env, caller: &Person, manager: &Person, member: &Person) -> Uuid {
    let input = CreateSpace {
        manager_ids: vec![manager.id],
        member_ids: vec![member.id],
        ..new_space("Private room", SpaceVisibility::Private)
    };
    create_space(env, caller, input).await.id
}

/// The `workspace.asset_unshared` audit rows of the org.
async fn unshared_audits(env: &Env) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = 'workspace.asset_unshared'")
        .fetch_one(env.pool())
        .await
        .unwrap()
}

/// The stored grants of `user_id` in the org, whatever asset or subject spelling.
async fn stored_grants(env: &Env, user_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM workspace_asset_grants \
         WHERE org_id = $1 AND subject_id = $2 AND subject_type IN ('user', 'guest')",
    )
    .bind(env.org)
    .bind(user_id)
    .fetch_one(env.pool())
    .await
    .unwrap()
}

#[tokio::test]
async fn lists_only_the_targets_direct_grants_on_live_space_assets() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let (_other, other_email) = named(&env, OrgRole::Member, "other").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let other_space = create_space(
        &env,
        &admin,
        new_space("Elsewhere", SpaceVisibility::Company),
    )
    .await;
    let budget = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    let roadmap = new_doc(&env, &admin, "Roadmap", Some(space.id)).await;
    let trashed = new_doc(&env, &admin, "Old notes", Some(space.id)).await;
    let mine = new_doc(&env, &admin, "My note", None).await;
    let far = new_doc(&env, &admin, "Far away", Some(other_space.id)).await;
    share(&env, &admin, budget, &target_email, AssetRole::Viewer).await;
    share(&env, &admin, roadmap, &target_email, AssetRole::Editor).await;
    share(&env, &admin, budget, &other_email, AssetRole::Viewer).await;
    share(&env, &admin, trashed, &target_email, AssetRole::Viewer).await;
    share(&env, &admin, mine, &target_email, AssetRole::Viewer).await;
    share(&env, &admin, far, &target_email, AssetRole::Viewer).await;
    // A group grant naming a group the target belongs to is not a direct grant to them.
    sqlx::query(
        "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, subject_id, role, granted_by) \
         VALUES ($1, $2, $3, 'group', $4, 'viewer', $5)",
    )
    .bind(Uuid::now_v7())
    .bind(env.org)
    .bind(budget)
    .bind(Uuid::now_v7())
    .bind(admin.id)
    .execute(env.pool())
    .await
    .unwrap();
    env.ws
        .trash_asset(&env.caller(&admin), trashed)
        .await
        .unwrap();

    let page = env
        .ws
        .list_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None, None)
        .await
        .unwrap();
    let got: Vec<(Uuid, &str, AssetRole)> = page
        .data
        .iter()
        .map(|g| (g.asset_id, g.asset_title.as_str(), g.role))
        .collect();
    assert_eq!(
        got,
        vec![
            (budget, "Budget plan", AssetRole::Viewer),
            (roadmap, "Roadmap", AssetRole::Editor),
        ]
    );
    assert_eq!(page.next_cursor, None);
    env.finish().await;
}

#[tokio::test]
async fn only_a_space_manager_may_list_or_remove_all() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let (viewer, viewer_email) = named(&env, OrgRole::Member, "viewer").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let doc = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    // Even the grantee cannot list: managing members is the gate, not holding a grant.
    share(&env, &admin, doc, &viewer_email, AssetRole::Viewer).await;

    let denied = env
        .ws
        .list_remaining_direct_grants(&env.caller(&viewer), space.id, target.id, None, None)
        .await;
    assert!(
        matches!(denied, Err(WorkspaceError::PermissionDenied)),
        "{denied:?}"
    );
    let denied = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&viewer), space.id, target.id, None)
        .await;
    assert!(
        matches!(denied, Err(WorkspaceError::PermissionDenied)),
        "{denied:?}"
    );
    // A caller of another organization cannot see the Space at all.
    let outsider_id = Uuid::now_v7();
    let outsider_org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(outsider_org)
        .bind("Other Org")
        .execute(env.pool())
        .await
        .unwrap();
    insert_member_with_email(
        env.pool(),
        outsider_org,
        outsider_id,
        OrgRole::Member,
        "outsider@remaining.test",
    )
    .await;
    let outsider = achilles_workspace::WorkspaceCaller {
        user_id: outsider_id,
        org_id: outsider_org,
        role: OrgRole::Member,
        request_id: None,
    };
    let hidden = env
        .ws
        .list_remaining_direct_grants(&outsider, space.id, target.id, None, None)
        .await;
    assert!(
        matches!(hidden, Err(WorkspaceError::NotFound)),
        "{hidden:?}"
    );
    env.finish().await;
}

#[tokio::test]
async fn pagination_walks_every_grant_once_and_refuses_a_bad_cursor() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    for title in ["Alpha", "Bravo", "Charlie", "Delta", "Echo"] {
        let doc = new_doc(&env, &admin, title, Some(space.id)).await;
        share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    }
    let mut titles = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = env
            .ws
            .list_remaining_direct_grants(
                &env.caller(&admin),
                space.id,
                target.id,
                Some("2"),
                cursor.as_deref(),
            )
            .await
            .unwrap();
        titles.extend(page.data.iter().map(|g| g.asset_title.clone()));
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    assert_eq!(titles, ["Alpha", "Bravo", "Charlie", "Delta", "Echo"]);
    let bad = env
        .ws
        .list_remaining_direct_grants(
            &env.caller(&admin),
            space.id,
            target.id,
            None,
            Some("not-a-cursor"),
        )
        .await;
    assert!(matches!(bad, Err(WorkspaceError::Invalid(_))), "{bad:?}");
    env.finish().await;
}

#[tokio::test]
async fn remove_all_uses_the_single_removal_path_and_repeats_to_zero() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space_id = private_space(&env, &admin, &admin, &target).await;
    let budget = new_doc(&env, &admin, "Budget plan", Some(space_id)).await;
    let roadmap = new_doc(&env, &admin, "Roadmap", Some(space_id)).await;
    share(&env, &admin, budget, &target_email, AssetRole::Viewer).await;
    share(&env, &admin, roadmap, &target_email, AssetRole::Editor).await;
    env.ws
        .remove_space_member(&env.caller(&admin), space_id, target.id)
        .await
        .unwrap();
    assert!(check(&env, &target, "viewer", &asset_ref(budget)).await);

    let audits_before = unshared_audits(&env).await;
    let revoked_before = revoked_outbox_rows(env.pool(), env.org).await;
    let outcome = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space_id, target.id, None)
        .await
        .unwrap();
    assert_eq!(outcome.removed_count, 2);
    assert_eq!(outcome.next_cursor, None);
    assert_eq!(stored_grants(&env, target.id).await, 0);
    assert!(!check(&env, &target, "viewer", &asset_ref(budget)).await);
    assert!(!check(&env, &target, "editor", &asset_ref(roadmap)).await);
    assert_eq!(unshared_audits(&env).await, audits_before + 2);
    assert!(revoked_outbox_rows(env.pool(), env.org).await > revoked_before);

    // A repeat (the answer was lost at COMMIT) ends at zero and audits nothing twice.
    let again = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space_id, target.id, None)
        .await
        .unwrap();
    assert_eq!(again.removed_count, 0);
    assert_eq!(unshared_audits(&env).await, audits_before + 2);
    env.finish().await;
}

/// Seeds `count` assets in `space_id` owned by `owner`, each with a viewer grant to `target`,
/// by SQL: the rows the bounded walk counts, without a service call per asset.
async fn seed_grants(
    env: &Env,
    owner: &Person,
    space_id: Uuid,
    target: &Person,
    prefix: &str,
    count: i64,
) {
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) \
         SELECT gen_random_uuid(), $1, 'doc', $2 || g, $3, $4 FROM generate_series(1, $5) g",
    )
    .bind(env.org)
    .bind(prefix)
    .bind(owner.id)
    .bind(space_id)
    .bind(count)
    .execute(env.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, subject_id, role, granted_by) \
         SELECT gen_random_uuid(), a.org_id, a.id, 'user', $2, 'viewer', $3 \
         FROM workspace_assets a WHERE a.org_id = $1 AND a.space_id = $4 AND a.title LIKE $5",
    )
    .bind(env.org)
    .bind(target.id)
    .bind(owner.id)
    .bind(space_id)
    .bind(format!("{prefix}%"))
    .execute(env.pool())
    .await
    .unwrap();
}

#[tokio::test]
async fn remove_all_is_bounded_per_call_and_continues_from_the_cursor() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, _) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    seed_grants(&env, &admin, space.id, &target, "Seeded ", 205).await;

    let first = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await
        .unwrap();
    assert_eq!(first.removed_count, 200);
    let cursor = first.next_cursor.expect("a bounded call continues");
    let second = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, Some(&cursor))
        .await
        .unwrap();
    assert_eq!(second.removed_count, 5);
    assert_eq!(second.next_cursor, None);
    assert_eq!(stored_grants(&env, target.id).await, 0);
    env.finish().await;
}

#[tokio::test]
async fn a_grant_made_after_the_list_goes_too_and_a_readded_member_keeps_no_direct_grant() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space_id = private_space(&env, &admin, &admin, &target).await;
    let budget = new_doc(&env, &admin, "Budget plan", Some(space_id)).await;
    let roadmap = new_doc(&env, &admin, "Roadmap", Some(space_id)).await;
    share(&env, &admin, budget, &target_email, AssetRole::Viewer).await;
    let listed = env
        .ws
        .list_remaining_direct_grants(&env.caller(&admin), space_id, target.id, None, None)
        .await
        .unwrap();
    assert_eq!(listed.data.len(), 1);

    // Made while the dialog is open, and the person rejoins the Space meanwhile: the
    // confirmed removal still takes every direct grant the scan finds.
    share(&env, &admin, roadmap, &target_email, AssetRole::Editor).await;
    env.ws
        .set_space_member(
            &env.caller(&admin),
            space_id,
            target.id,
            SpaceMemberRole::Member,
        )
        .await
        .unwrap();
    let outcome = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space_id, target.id, None)
        .await
        .unwrap();
    assert_eq!(outcome.removed_count, 2);
    assert_eq!(stored_grants(&env, target.id).await, 0);
    env.finish().await;
}

#[tokio::test]
async fn remove_all_races_trash_and_grant_creation_without_deadlock() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    for round in 0..20 {
        let doc = new_doc(&env, &admin, &format!("Race {round}"), Some(space.id)).await;
        share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
        let ws = env.ws.clone();
        let caller = env.caller(&admin);
        let removing = tokio::spawn(async move {
            ws.remove_all_remaining_direct_grants(&caller, space.id, target.id, None)
                .await
        });
        let trashed = env.ws.trash_asset(&env.caller(&admin), doc).await;
        let removed = removing.await.unwrap().unwrap();
        trashed.unwrap();
        let _ = removed;
        let still = sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM workspace_asset_grants WHERE asset_id = $1",
        )
        .bind(doc)
        .fetch_one(env.pool())
        .await
        .unwrap();
        let trashed_at: Option<String> = sqlx::query_scalar(
            "SELECT to_char(trashed_at, 'YYYY') FROM workspace_assets WHERE id = $1",
        )
        .bind(doc)
        .fetch_one(env.pool())
        .await
        .unwrap();
        assert!(
            still == 0 || trashed_at.is_some(),
            "round {round}: a surviving grant sits on a live asset"
        );
    }
    for round in 0..20 {
        let doc = new_doc(&env, &admin, &format!("Fresh {round}"), Some(space.id)).await;
        let ws = env.ws.clone();
        let caller = env.caller(&admin);
        let removing = tokio::spawn(async move {
            ws.remove_all_remaining_direct_grants(&caller, space.id, target.id, None)
                .await
        });
        let granted = env
            .ws
            .create_grant(
                &env.caller(&admin),
                doc,
                CreateGrant {
                    target: GrantTarget::Email(target_email.clone()),
                    role: AssetRole::Viewer,
                    notify: false,
                },
            )
            .await;
        removing.await.unwrap().unwrap();
        granted.unwrap();
        let listed = env
            .ws
            .list_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None, None)
            .await
            .unwrap();
        let stored: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM workspace_asset_grants g \
             JOIN workspace_assets a ON a.org_id = g.org_id AND a.id = g.asset_id \
             WHERE g.org_id = $1 AND a.space_id = $2 AND a.trashed_at IS NULL \
               AND g.subject_id = $3 AND g.subject_type IN ('user', 'guest')",
        )
        .bind(env.org)
        .bind(space.id)
        .bind(target.id)
        .fetch_one(env.pool())
        .await
        .unwrap();
        assert_eq!(listed.data.len() as i64, stored, "round {round}");
    }
    env.finish().await;
}

#[tokio::test]
async fn remove_all_races_a_move_out_of_the_space() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let from = create_space(&env, &admin, new_space("From", SpaceVisibility::Company)).await;
    let to = create_space(&env, &admin, new_space("To", SpaceVisibility::Company)).await;
    for round in 0..20 {
        let doc = new_doc(&env, &admin, &format!("Moving {round}"), Some(from.id)).await;
        share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
        let ws = env.ws.clone();
        let caller = env.caller(&admin);
        let removing = tokio::spawn(async move {
            ws.remove_all_remaining_direct_grants(&caller, from.id, target.id, None)
                .await
        });
        let moved = env
            .ws
            .move_asset(&env.caller(&admin), doc, Some(to.id))
            .await;
        removing.await.unwrap().unwrap();
        moved.unwrap();
        let row: (Uuid, i64) = sqlx::query_as(
            "SELECT a.space_id, count(g.id) FROM workspace_assets a \
             LEFT JOIN workspace_asset_grants g ON g.asset_id = a.id AND g.subject_id = $2 \
             WHERE a.id = $1 GROUP BY a.space_id",
        )
        .bind(doc)
        .bind(target.id)
        .fetch_one(env.pool())
        .await
        .unwrap();
        assert!(
            row.1 == 0 || row.0 == to.id,
            "round {round}: a surviving grant sits on an asset still in the first Space"
        );
        // Put it back for the next round's clean start is unnecessary: titles differ.
    }
    env.finish().await;
}

#[tokio::test]
async fn the_list_query_uses_an_index_under_a_generic_plan() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, _) = named(&env, OrgRole::Member, "target").await;
    let (other, _) = named(&env, OrgRole::Member, "other").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    seed_grants(&env, &admin, space.id, &other, "Other ", 3000).await;
    seed_grants(&env, &admin, space.id, &target, "Target ", 3).await;
    sqlx::query("ANALYZE workspace_asset_grants")
        .execute(env.pool())
        .await
        .unwrap();
    sqlx::query("ANALYZE workspace_assets")
        .execute(env.pool())
        .await
        .unwrap();
    // The list query of `spaces::remaining_grants`, spelled with literals here so the plan
    // can be read; keep the two texts together when either changes.
    let mut conn = env.pool().acquire().await.unwrap();
    sqlx::query("SET plan_cache_mode = force_generic_plan")
        .execute(&mut *conn)
        .await
        .unwrap();
    let plan_value: serde_json::Value = sqlx::query_scalar(
        "EXPLAIN (FORMAT JSON) \
         SELECT g.id, g.asset_id, a.title, g.role FROM workspace_asset_grants g \
         JOIN workspace_assets a ON a.org_id = g.org_id AND a.id = g.asset_id \
         WHERE g.org_id = $1 AND a.space_id = $2 AND a.trashed_at IS NULL \
           AND g.subject_id = $3 AND g.subject_type IN ('user', 'guest') \
         ORDER BY a.title ASC, a.id ASC, g.id ASC LIMIT 51",
    )
    .bind(env.org)
    .bind(space.id)
    .bind(target.id)
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    let plan = plan_value.to_string();
    assert!(
        plan.contains("idx_workspace_asset_grants_subject")
            || plan.contains("uq_workspace_asset_grants_subject"),
        "the generic plan must reach the target's grants by index, not scan them all: {plan}"
    );
    assert!(
        !plan.contains("Seq Scan on workspace_asset_grants"),
        "{plan}"
    );
    // The acquired connection must return to the pool before finish drops the database.
    drop(conn);
    env.finish().await;
}

/// A service over the env's pool with the outbox wake and commit seam the test installs.
fn seamed_service(
    env: &Env,
    wake: std::sync::Arc<tokio::sync::Notify>,
    seam: achilles_workspace::CommitSeam,
) -> achilles_workspace::WorkspaceService {
    achilles_workspace::WorkspaceService::new(
        env.pool().clone(),
        env.perm.clone(),
        achilles_workspace::WorkspaceHooks::default(),
    )
    .with_outbox_wake(wake)
    .with_commit_seam_for_test(seam)
}

fn io_error() -> sqlx::Error {
    sqlx::Error::Io(std::io::Error::new(
        std::io::ErrorKind::ConnectionReset,
        "connection reset by peer",
    ))
}

#[tokio::test]
async fn a_failed_batch_still_wakes_the_outbox_for_grants_it_already_committed() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    for title in ["Alpha", "Bravo"] {
        let doc = new_doc(&env, &admin, title, Some(space.id)).await;
        share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    }
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let commits = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let seam: achilles_workspace::CommitSeam = {
        let commits = commits.clone();
        std::sync::Arc::new(move |tx| {
            let commits = commits.clone();
            Box::pin(async move {
                if commits.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    tx.commit().await
                } else {
                    drop(tx);
                    Err(io_error())
                }
            })
        })
    };
    let ws = seamed_service(&env, wake.clone(), seam);
    let notified = wake.notified();
    tokio::pin!(notified);
    let outcome = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await;
    assert!(outcome.is_err(), "the second grant's failure must surface");
    // The first grant committed before the failure: its revoke frame must not wait
    // for the dispatcher's poll, so the wake fired on the error path too.
    tokio::time::timeout(std::time::Duration::from_secs(5), &mut notified)
        .await
        .expect("the outbox was woken for the committed grant");
    assert_eq!(stored_grants(&env, target.id).await, 1);
    env.finish().await;
}

#[tokio::test]
async fn a_commit_whose_reply_was_lost_still_counts_as_removed() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let doc = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    let seam: achilles_workspace::CommitSeam = std::sync::Arc::new(|tx| {
        Box::pin(async move {
            // The commit lands; only its reply is lost.
            let _ = tx.commit().await;
            Err(io_error())
        })
    });
    let ws = seamed_service(&env, std::sync::Arc::new(tokio::sync::Notify::new()), seam);
    let audits_before = unshared_audits(&env).await;
    let outcome = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await
        .unwrap();
    assert_eq!(outcome.removed_count, 1);
    assert_eq!(stored_grants(&env, target.id).await, 0);
    assert_eq!(unshared_audits(&env).await, audits_before + 1);
    env.finish().await;
}

#[tokio::test]
async fn remove_all_stops_at_ten_seconds_and_continues_from_the_cursor() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, _) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    seed_grants(&env, &admin, space.id, &target, "Seeded ", 30).await;
    // Each commit takes 400 ms: a 200-grant batch cannot finish inside the 10 s budget.
    let seam: achilles_workspace::CommitSeam = std::sync::Arc::new(|tx| {
        Box::pin(async move {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            tx.commit().await
        })
    });
    let ws = seamed_service(&env, std::sync::Arc::new(tokio::sync::Notify::new()), seam);
    let audits_before = unshared_audits(&env).await;
    let first = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await
        .unwrap();
    assert!(
        first.removed_count < 30,
        "the budget must cut the batch short"
    );
    let mut cursor = first
        .next_cursor
        .expect("the spent budget returns a cursor");
    let mut total = first.removed_count;
    for _ in 0..10 {
        let next = ws
            .remove_all_remaining_direct_grants(
                &env.caller(&admin),
                space.id,
                target.id,
                Some(&cursor),
            )
            .await
            .unwrap();
        total += next.removed_count;
        match next.next_cursor {
            Some(c) => cursor = c,
            None => break,
        }
    }
    assert_eq!(total, 30);
    assert_eq!(stored_grants(&env, target.id).await, 0);
    assert_eq!(unshared_audits(&env).await, audits_before + 30);
    env.finish().await;
}

#[tokio::test]
async fn remove_all_rechecks_the_manager_in_each_grants_transaction() {
    let env = Env::new().await;
    let (boss, _) = named(&env, OrgRole::Owner, "boss").await;
    // The manager is a plain member: an org owner keeps managing a company Space
    // through the org tuples even after leaving its member rows.
    let (admin, _) = named(&env, OrgRole::Member, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    // A company Space lists no members; the manager row alone makes `admin` manage it,
    // and the direct grants to `target` are what the walk removes.
    let input = CreateSpace {
        manager_ids: vec![admin.id],
        ..new_space("Room", SpaceVisibility::Company)
    };
    let space = create_space(&env, &boss, input).await;
    for title in ["Alpha", "Bravo", "Charlie"] {
        let doc = new_doc(&env, &boss, title, Some(space.id)).await;
        share(&env, &boss, doc, &target_email, AssetRole::Viewer).await;
    }
    // After the first grant commits, the caller stops managing the Space (the seam
    // removes the caller's own member row through a second service).
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let commits = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let seam: achilles_workspace::CommitSeam = {
        let ws2 = env.ws.clone();
        let admin_caller = env.caller(&admin);
        let commits = commits.clone();
        let space_id = space.id;
        let admin_id = admin.id;
        std::sync::Arc::new(move |tx| {
            let ws2 = ws2.clone();
            let admin_caller = admin_caller.clone();
            let commits = commits.clone();
            Box::pin(async move {
                let first = commits.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
                let result = tx.commit().await;
                if first {
                    ws2.remove_space_member(&admin_caller, space_id, admin_id)
                        .await
                        .unwrap();
                }
                result
            })
        })
    };
    let ws = seamed_service(&env, wake.clone(), seam);
    let notified = wake.notified();
    tokio::pin!(notified);
    let outcome = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await;
    assert!(
        matches!(outcome, Err(WorkspaceError::PermissionDenied)),
        "{outcome:?}"
    );
    // Alpha committed before the loss; Bravo and Charlie were never touched.
    assert_eq!(stored_grants(&env, target.id).await, 2);
    tokio::time::timeout(std::time::Duration::from_secs(5), &mut notified)
        .await
        .expect("the outbox was woken for the committed grant");
    env.finish().await;
}

#[tokio::test]
async fn a_cursor_minted_for_another_space_or_person_is_refused() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let (other, other_email) = named(&env, OrgRole::Member, "other").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let elsewhere = create_space(
        &env,
        &admin,
        new_space("Elsewhere", SpaceVisibility::Company),
    )
    .await;
    for title in ["Alpha", "Bravo"] {
        let doc = new_doc(&env, &admin, title, Some(space.id)).await;
        share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    }
    let doc = new_doc(&env, &admin, "Charlie", Some(space.id)).await;
    share(&env, &admin, doc, &other_email, AssetRole::Viewer).await;

    let page = env
        .ws
        .list_remaining_direct_grants(&env.caller(&admin), space.id, target.id, Some("1"), None)
        .await
        .unwrap();
    let cursor = page.next_cursor.expect("a first page continues");
    let wrong_space = env
        .ws
        .list_remaining_direct_grants(
            &env.caller(&admin),
            elsewhere.id,
            target.id,
            None,
            Some(&cursor),
        )
        .await;
    assert!(
        matches!(wrong_space, Err(WorkspaceError::Invalid(_))),
        "{wrong_space:?}"
    );
    let wrong_person = env
        .ws
        .list_remaining_direct_grants(&env.caller(&admin), space.id, other.id, None, Some(&cursor))
        .await;
    assert!(
        matches!(wrong_person, Err(WorkspaceError::Invalid(_))),
        "{wrong_person:?}"
    );
    let wrong_space = env
        .ws
        .remove_all_remaining_direct_grants(
            &env.caller(&admin),
            elsewhere.id,
            target.id,
            Some(&cursor),
        )
        .await;
    assert!(
        matches!(wrong_space, Err(WorkspaceError::Invalid(_))),
        "{wrong_space:?}"
    );
    let wrong_person = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, other.id, Some(&cursor))
        .await;
    assert!(
        matches!(wrong_person, Err(WorkspaceError::Invalid(_))),
        "{wrong_person:?}"
    );
    let continued = env
        .ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, Some(&cursor))
        .await
        .unwrap();
    assert_eq!(continued.removed_count, 1);
    assert_eq!(continued.next_cursor, None);
    env.finish().await;
}

#[tokio::test]
async fn a_commit_landing_past_the_deadline_still_counts_and_wakes() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let doc = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    // The reply is lost at 11 s: past the 10 s budget, so no retry can run. The commit
    // lands meanwhile and the settle read must still count it.
    let seam: achilles_workspace::CommitSeam = std::sync::Arc::new(|tx| {
        Box::pin(async move {
            tokio::time::sleep(std::time::Duration::from_secs(11)).await;
            let _ = tx.commit().await;
            Err(io_error())
        })
    });
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let ws = seamed_service(&env, wake.clone(), seam);
    let notified = wake.notified();
    tokio::pin!(notified);
    let outcome = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await
        .unwrap();
    assert_eq!(outcome.removed_count, 1);
    assert_eq!(outcome.next_cursor, None);
    assert_eq!(stored_grants(&env, target.id).await, 0);
    tokio::time::timeout(std::time::Duration::from_secs(5), &mut notified)
        .await
        .expect("the outbox was woken for the landed commit");
    env.finish().await;
}

#[tokio::test]
async fn a_rolled_back_commit_followed_by_trash_is_not_a_removal() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let doc = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    // The commit rolls back, then the asset is trashed before any retry looks: the
    // grant is still there, so nothing was removed.
    let seam: achilles_workspace::CommitSeam = {
        let pool = env.pool().clone();
        std::sync::Arc::new(move |tx| {
            let pool = pool.clone();
            Box::pin(async move {
                drop(tx);
                sqlx::query(
                    "UPDATE workspace_assets SET trashed_at = now(), \
                     purge_at = now() + interval '30 days' WHERE id = $1",
                )
                .bind(doc)
                .execute(&pool)
                .await
                .unwrap();
                Err(io_error())
            })
        })
    };
    let ws = seamed_service(&env, std::sync::Arc::new(tokio::sync::Notify::new()), seam);
    let outcome = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await
        .unwrap();
    assert_eq!(outcome.removed_count, 0);
    assert_eq!(stored_grants(&env, target.id).await, 1);
    env.finish().await;
}

#[tokio::test]
async fn a_landed_commit_followed_by_a_move_out_of_the_space_is_a_removal() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let elsewhere = create_space(
        &env,
        &admin,
        new_space("Elsewhere", SpaceVisibility::Company),
    )
    .await;
    let doc = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    // The commit lands and only its reply is lost; then the asset moves out of the
    // Space. The grant is gone, so the removal counts.
    let seam: achilles_workspace::CommitSeam = {
        let pool = env.pool().clone();
        let elsewhere_id = elsewhere.id;
        std::sync::Arc::new(move |tx| {
            let pool = pool.clone();
            Box::pin(async move {
                let _ = tx.commit().await;
                sqlx::query("UPDATE workspace_assets SET space_id = $1 WHERE id = $2")
                    .bind(elsewhere_id)
                    .bind(doc)
                    .execute(&pool)
                    .await
                    .unwrap();
                Err(io_error())
            })
        })
    };
    let ws = seamed_service(&env, std::sync::Arc::new(tokio::sync::Notify::new()), seam);
    let outcome = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await
        .unwrap();
    assert_eq!(outcome.removed_count, 1);
    assert_eq!(stored_grants(&env, target.id).await, 0);
    env.finish().await;
}

/// A seam that commits, then has another connection hold the asset's row lock for `held`
/// before the reply is lost, so the read that settles the outcome has to wait.
fn commit_then_hold_lock(
    pool: sqlx::PgPool,
    asset: uuid::Uuid,
    held: std::time::Duration,
) -> achilles_workspace::CommitSeam {
    std::sync::Arc::new(move |tx| {
        let pool = pool.clone();
        Box::pin(async move {
            tx.commit().await?;
            let mut holder = pool.begin().await?;
            sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE")
                .bind(asset)
                .execute(&mut *holder)
                .await?;
            tokio::spawn(async move {
                tokio::time::sleep(held).await;
                let _ = holder.rollback().await;
            });
            Err(io_error())
        })
    })
}

#[tokio::test]
async fn a_settle_read_that_times_out_once_still_counts_the_landed_commit() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let doc = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    // Longer than the 5 s lock timeout: the first settle read fails, the second succeeds.
    let held = std::time::Duration::from_millis(5_500);
    let seam = commit_then_hold_lock(env.pool().clone(), doc, held);
    let ws = seamed_service(&env, std::sync::Arc::new(tokio::sync::Notify::new()), seam);
    let outcome = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await
        .unwrap();
    assert_eq!(outcome.removed_count, 1);
    assert_eq!(outcome.next_cursor, None);
    env.finish().await;
}

#[tokio::test]
async fn an_outcome_no_read_can_settle_fails_the_call_and_still_wakes_the_outbox() {
    let env = Env::new().await;
    let (admin, _) = named(&env, OrgRole::Owner, "admin").await;
    let (target, target_email) = named(&env, OrgRole::Member, "target").await;
    let space = create_space(&env, &admin, new_space("Room", SpaceVisibility::Company)).await;
    let doc = new_doc(&env, &admin, "Budget plan", Some(space.id)).await;
    share(&env, &admin, doc, &target_email, AssetRole::Viewer).await;
    let held = std::time::Duration::from_secs(14);
    let seam = commit_then_hold_lock(env.pool().clone(), doc, held);
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let ws = seamed_service(&env, wake.clone(), seam);
    let result = ws
        .remove_all_remaining_direct_grants(&env.caller(&admin), space.id, target.id, None)
        .await;
    assert!(
        result.is_err(),
        "a wrong count must not be given: {result:?}"
    );
    tokio::time::timeout(std::time::Duration::from_secs(1), wake.notified())
        .await
        .expect("the outbox was woken for a commit that may have landed");
    // Let the holder go before the database is dropped.
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    env.finish().await;
}
