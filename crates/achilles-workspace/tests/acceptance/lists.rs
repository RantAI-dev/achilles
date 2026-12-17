//! A9 list cells that need grants, and a star on an asset the user lost (plan section 8), and A14
//! predicate parity: the starred list, which applies the visibility predicate, must agree with
//! `check(viewer)` on every (user, live asset) pair, and the access flags with `check` too.
//! Written by the lead before the build; do not edit to make a test pass.

use std::collections::BTreeSet;

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_workspace::assets::{
    AssetRole, AssetView, CreateAssetInput, GrantSubject, set_principal_role,
};
use achilles_workspace::lists::View;
use achilles_workspace::spaces::{DefaultAccess, SpaceVisibility};
use achilles_workspace::{WorkspaceContext, WorkspaceHooks};
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{
    Env, Person, asset_ref, check, create_space, create_team, new_space, query, space_ref,
    view_space,
};

async fn create_doc(env: &Env, caller: &Person, title: &str, space_id: Option<Uuid>) -> AssetView {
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
}

/// Sets `subject`'s direct grant on `asset` through the one grant writer.
async fn grant(env: &Env, caller: &Person, asset: Uuid, subject: GrantSubject, role: AssetRole) {
    let caller = env.caller(caller);
    let hooks = WorkspaceHooks::default();
    let ctx = WorkspaceContext::new(&caller, env.perm.as_ref(), &hooks);
    let mut tx = env.pool().begin().await.unwrap();
    set_principal_role(&mut tx, &ctx, asset, subject, Some(role))
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// A star row written behind the API, so a test can list stars the user may no longer see.
async fn star_by_sql(pool: &PgPool, org: Uuid, user: Uuid, asset: Uuid) {
    sqlx::query(
        "INSERT INTO workspace_asset_stars (id, org_id, user_id, asset_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user)
    .bind(asset)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a9_a_star_on_an_asset_the_user_lost_is_hidden_and_the_star_is_kept() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let member = env.person(OrgRole::Member).await;
    let mut private = new_space("Leadership", SpaceVisibility::Private);
    private.manager_ids = vec![owner.id];
    private.member_ids = vec![member.id];
    let leadership = create_space(&env, &owner, private).await;
    let doc = create_doc(&env, &owner, "Hiring plan", Some(leadership.id)).await;

    env.ws
        .star_asset(&env.caller(&member), doc.id)
        .await
        .unwrap();
    env.ws
        .remove_space_member(&env.caller(&owner), leadership.id, member.id)
        .await
        .unwrap();

    let starred = env
        .ws
        .list_assets(&env.caller(&member), &query(View::Starred), None)
        .await
        .unwrap();
    assert!(
        starred.data.iter().all(|asset| asset.id != doc.id),
        "a star on an asset the user can no longer view is hidden"
    );
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_asset_stars WHERE user_id = $1 AND asset_id = $2",
    )
    .bind(member.id)
    .bind(doc.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(kept, 1, "the star row is hidden, not deleted");
    env.finish().await;
}

#[tokio::test]
async fn a9_a_user_grant_lists_once_in_shared_with_me_and_shows_in_starred() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let member = env.person(OrgRole::Member).await;
    let doc = create_doc(&env, &owner, "Vendor list", None).await;
    grant(
        &env,
        &owner,
        doc.id,
        GrantSubject::User(member.id),
        AssetRole::Commenter,
    )
    .await;
    env.ws
        .star_asset(&env.caller(&member), doc.id)
        .await
        .unwrap();

    let shared = env
        .ws
        .list_assets(&env.caller(&member), &query(View::SharedWithMe), None)
        .await
        .unwrap();
    let hits = shared
        .data
        .iter()
        .filter(|asset| asset.id == doc.id)
        .count();
    assert_eq!(hits, 1, "a granted asset lists once in shared-with-me");
    let role = shared
        .data
        .iter()
        .find(|asset| asset.id == doc.id)
        .map(|asset| asset.access.role.as_str());
    assert_eq!(role, Some("commenter"), "the grant role is the access role");

    let starred = env
        .ws
        .list_assets(&env.caller(&member), &query(View::Starred), None)
        .await
        .unwrap();
    assert!(
        starred.data.iter().any(|asset| asset.id == doc.id),
        "a visible star shows in starred"
    );
    env.finish().await;
}

#[tokio::test]
async fn a14_the_starred_predicate_and_the_access_flags_agree_with_check_on_every_pair() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let admin = env.person(OrgRole::Admin).await;
    let member = env.person(OrgRole::Member).await;
    let outsider = env.person(OrgRole::Member).await;
    let guest = env.person(OrgRole::Guest).await;
    let stranger_guest = env.person(OrgRole::Guest).await;

    let handbook = create_space(&env, &owner, view_space("Handbook")).await;
    let mut leadership_input = new_space("Leadership", SpaceVisibility::Private);
    leadership_input.manager_ids = vec![owner.id];
    leadership_input.member_ids = vec![member.id, admin.id];
    let leadership = create_space(&env, &owner, leadership_input).await;
    let mut product_input = new_space("Product", SpaceVisibility::Company);
    product_input.default_access = Some(DefaultAccess::Edit);
    let product = create_space(&env, &owner, product_input).await;
    // The team branch of the predicate: `member` is on the team, `outsider` is not.
    let team = create_team(&env, &owner, &admin, &[member], false).await;
    let mut platform_input = new_space("Platform", SpaceVisibility::Team);
    platform_input.team_id = Some(team.id);
    let platform = create_space(&env, &owner, platform_input).await;

    let drive = create_doc(&env, &owner, "Drive notes", None).await;
    let in_handbook = create_doc(&env, &owner, "Handbook page", Some(handbook.id)).await;
    let in_leadership = create_doc(&env, &owner, "Budget", Some(leadership.id)).await;
    let in_product = create_doc(&env, &owner, "Launch", Some(product.id)).await;
    let in_platform = create_doc(&env, &owner, "Release checklist", Some(platform.id)).await;
    let granted = create_doc(&env, &owner, "Shared with a guest", None).await;
    grant(
        &env,
        &owner,
        granted.id,
        GrantSubject::Guest(guest.id),
        AssetRole::Viewer,
    )
    .await;
    grant(
        &env,
        &owner,
        drive.id,
        GrantSubject::User(outsider.id),
        AssetRole::Commenter,
    )
    .await;
    let trashed = create_doc(&env, &owner, "Old draft", None).await;
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE id = $1",
    )
    .bind(trashed.id)
    .execute(env.pool())
    .await
    .unwrap();

    let live = [
        drive.id,
        in_handbook.id,
        in_leadership.id,
        in_product.id,
        in_platform.id,
        granted.id,
    ];
    let people = [owner, admin, member, outsider, guest, stranger_guest];
    for person in &people {
        for asset in live.iter().chain(std::iter::once(&trashed.id)) {
            star_by_sql(env.pool(), env.org, person.id, *asset).await;
        }
    }

    for person in &people {
        let page = env
            .ws
            .list_assets(&env.caller(person), &query(View::Starred), None)
            .await
            .unwrap();
        let listed: BTreeSet<Uuid> = page.data.iter().map(|asset| asset.id).collect();
        assert!(!listed.contains(&trashed.id), "trashed assets never appear");

        for asset in live {
            let visible = check(&env, person, "viewer", &asset_ref(asset)).await;
            assert_eq!(
                listed.contains(&asset),
                visible,
                "the visibility predicate and check(viewer) disagree for {:?} on {asset}",
                person.role
            );
            if let Some(view) = page.data.iter().find(|view| view.id == asset) {
                let can_rename = check(&env, person, "editor", &asset_ref(asset)).await;
                assert_eq!(view.access.can_rename, can_rename, "canRename on {asset}");
                // canDuplicate is viewer, except a guest who does not own the asset and
                // is not an editor of its Space never copies it into My Drive. The guest
                // viewer grant on `granted` is that pair: visible, yet not duplicable.
                let is_owner = check(&env, person, "owner", &asset_ref(asset)).await;
                let space_id = [
                    (in_handbook.id, Some(handbook.id)),
                    (in_leadership.id, Some(leadership.id)),
                    (in_product.id, Some(product.id)),
                    (in_platform.id, Some(platform.id)),
                ]
                .into_iter()
                .find(|(asset_id, _)| *asset_id == asset)
                .map(|(_, space_id)| space_id)
                .unwrap_or_default();
                let space_editor = match space_id {
                    Some(space_id) => check(&env, person, "editor", &space_ref(space_id)).await,
                    None => false,
                };
                let expected_can_duplicate =
                    visible && (person.role != OrgRole::Guest || is_owner || space_editor);
                assert_eq!(
                    view.access.can_duplicate, expected_can_duplicate,
                    "canDuplicate on {asset}"
                );
            }
        }
    }
    env.finish().await;
}
