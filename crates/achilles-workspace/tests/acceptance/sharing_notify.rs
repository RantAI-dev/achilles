//! Notifications for direct grants (W4-2b, PR B, plan Behaviour 12): the `workspace.asset_shared`
//! outbox row that a new grant or a raised role writes in the grant's own transaction, and the
//! writes that add none. Each test drives the service and reads `outbox_events`.
//! Written by the test worker before the build; do not edit to make a test pass.

use achilles_auth::OrgRole;
use achilles_contacts::Caller;
use achilles_contacts::user_groups::{CreateUserGroup, UserGroupService};
use achilles_core::asset_kind::AssetKind;
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::{
    AssetRole, AssetView, CreateAssetInput, CreateGrant, GrantTarget, GrantWrite,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{Env, Person, insert_member_with_email, write_org_tuples};

/// A person of the env's org with the primary email `<name>@notify.test`, and that email.
async fn named(env: &Env, role: OrgRole, name: &str) -> (Person, String) {
    let id = Uuid::now_v7();
    let email = format!("{name}@notify.test");
    insert_member_with_email(env.pool(), env.org, id, role, &email).await;
    write_org_tuples(env.pool(), env.org, id, role).await;
    (Person { id, role }, email)
}

/// A document `caller` creates in My Drive.
async fn new_doc(env: &Env, caller: &Person, title: &str) -> AssetView {
    env.ws
        .create_asset(
            &env.caller(caller),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: title.to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
}

/// One grant `caller` makes on `asset`, with the request's `notify` flag.
async fn share(
    env: &Env,
    caller: &Person,
    asset: Uuid,
    target: GrantTarget,
    role: AssetRole,
    notify: bool,
) -> Result<GrantWrite, WorkspaceError> {
    env.ws
        .create_grant(
            &env.caller(caller),
            asset,
            CreateGrant {
                target,
                role,
                notify,
            },
        )
        .await
}

/// A user group of the env's org, owned by `owner`, with `members` on its roster.
async fn group(env: &Env, owner: &Person, members: &[Person]) -> Uuid {
    let caller = Caller {
        user_id: owner.id,
        org_id: env.org,
        role: owner.role,
        request_id: None,
    };
    UserGroupService::new(env.pool().clone())
        .create(
            &caller,
            CreateUserGroup {
                handle: format!("g-{}", Uuid::now_v7().simple()),
                name: "Launch crew".to_owned(),
                description: String::new(),
                member_ids: members.iter().map(|m| m.id.to_string()).collect(),
            },
        )
        .await
        .unwrap()
        .id
}

/// One `workspace.asset_shared` outbox row.
#[derive(Debug)]
struct SharedRow {
    org_id: Option<Uuid>,
    delivery_mode: String,
    target_user_id: Option<Uuid>,
    payload: Value,
}

/// The `workspace.asset_shared` rows of `asset`, oldest first.
async fn shared_rows(pool: &PgPool, asset: Uuid) -> Vec<SharedRow> {
    let rows: Vec<(Option<Uuid>, String, Option<Uuid>, String)> = sqlx::query_as(
        "SELECT org_id, delivery_mode, target_user_id, payload::text \
         FROM outbox_events \
         WHERE event_type = 'workspace.asset_shared' AND aggregate_id = $1 \
         ORDER BY id",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .map(
            |(org_id, delivery_mode, target_user_id, payload)| SharedRow {
                org_id,
                delivery_mode,
                target_user_id,
                payload: serde_json::from_str(&payload).unwrap(),
            },
        )
        .collect()
}

// Behaviour 12: a new grant or a raised role writes one row, and nothing else writes one.

#[tokio::test]
async fn b12_a_new_user_grant_writes_one_asset_shared_row_for_that_user() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
        true,
    )
    .await
    .unwrap();

    let rows = shared_rows(env.pool(), asset.id).await;
    assert_eq!(rows.len(), 1, "a new grant writes exactly one row");
    let row = &rows[0];
    assert_eq!(row.org_id, Some(env.org));
    assert_eq!(row.delivery_mode, "consumer_only");
    assert_eq!(row.target_user_id, Some(mira.id));
    assert_eq!(
        row.payload,
        json!({
            "assetId": asset.id,
            "subjectType": "user",
            "subjectId": mira.id,
            "role": "viewer",
            "sharedBy": owner.id,
        })
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_new_guest_grant_names_the_guest_as_subject() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (gus, gus_email) = named(&env, OrgRole::Guest, "gus").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(gus_email),
        AssetRole::Commenter,
        true,
    )
    .await
    .unwrap();

    let rows = shared_rows(env.pool(), asset.id).await;
    assert_eq!(rows.len(), 1, "a guest grant writes exactly one row");
    assert_eq!(rows[0].target_user_id, Some(gus.id));
    assert_eq!(rows[0].payload["subjectType"], "guest");
    assert_eq!(rows[0].payload["subjectId"], json!(gus.id));
    assert_eq!(rows[0].payload["role"], "commenter");
    env.finish().await;
}

#[tokio::test]
async fn b12_a_new_group_grant_writes_one_row_with_no_single_target() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let crew = group(&env, &owner, &[mira]).await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(crew),
        AssetRole::Editor,
        true,
    )
    .await
    .unwrap();

    let rows = shared_rows(env.pool(), asset.id).await;
    assert_eq!(rows.len(), 1, "a group grant writes exactly one row");
    assert_eq!(rows[0].delivery_mode, "consumer_only");
    assert_eq!(
        rows[0].target_user_id, None,
        "members are expanded at consume time"
    );
    assert_eq!(
        rows[0].payload,
        json!({
            "assetId": asset.id,
            "subjectType": "group",
            "subjectId": crew,
            "role": "editor",
            "sharedBy": owner.id,
        })
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_raised_role_writes_one_more_row_carrying_the_new_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
        true,
    )
    .await
    .unwrap();
    let before = shared_rows(env.pool(), asset.id).await;
    assert_eq!(before.len(), 1, "the new grant wrote its row first");

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Editor,
        true,
    )
    .await
    .unwrap();

    let rows = shared_rows(env.pool(), asset.id).await;
    assert_eq!(rows.len(), 2, "a raised role writes exactly one more row");
    assert_eq!(rows[1].target_user_id, Some(mira.id));
    assert_eq!(rows[1].payload["role"], "editor");
    assert_eq!(rows[1].payload["sharedBy"], json!(owner.id));
    env.finish().await;
}

#[tokio::test]
async fn b12_a_lowered_or_equal_role_writes_no_row() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Editor,
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "the new grant wrote its row first"
    );

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
        true,
    )
    .await
    .unwrap();
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
        true,
    )
    .await
    .unwrap();

    let rows = shared_rows(env.pool(), asset.id).await;
    assert_eq!(rows.len(), 1, "a lowered or an equal role writes no row");
    assert_eq!(rows[0].target_user_id, Some(mira.id));
    assert_eq!(rows[0].payload["role"], "editor");
    env.finish().await;
}

#[tokio::test]
async fn b12_a_grant_with_notify_false_writes_no_row_even_when_new_or_raised() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (_mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
        false,
    )
    .await
    .unwrap();
    assert_eq!(shared_rows(env.pool(), asset.id).await.len(), 0);

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Editor,
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "notify true on the raise writes its row"
    );

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Commenter,
        false,
    )
    .await
    .unwrap();
    assert_eq!(shared_rows(env.pool(), asset.id).await.len(), 1);
    env.finish().await;
}

#[tokio::test]
async fn b12_removing_a_grant_writes_no_row() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (_mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    let written = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "the new grant wrote its row first"
    );

    env.ws
        .delete_grant(&env.caller(&owner), asset.id, written.grant.id)
        .await
        .unwrap();

    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "a delete writes no row"
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_refused_grant_writes_no_row_because_the_row_shares_its_transaction() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let (_gus, gus_email) = named(&env, OrgRole::Member, "gus").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "the new grant wrote its row first"
    );

    // A viewer may not share: 403, and no row.
    let refused = share(
        &env,
        &mira,
        asset.id,
        GrantTarget::Email(gus_email),
        AssetRole::Viewer,
        true,
    )
    .await;
    assert!(matches!(refused, Err(WorkspaceError::PermissionDenied)));

    // An unknown email: 404 before any write, and no row.
    let unknown = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email("nobody@notify.test".to_owned()),
        AssetRole::Viewer,
        true,
    )
    .await;
    assert!(matches!(
        unknown,
        Err(WorkspaceError::ShareRecipientNotFound)
    ));

    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "a refused grant writes no row"
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_patch_that_raises_a_role_writes_one_row_carrying_the_new_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    // The grant starts as a viewer with notify false, so only the PATCH can write a row.
    let granted = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        0,
        "the notify false grant wrote no row"
    );

    // PATCH has no notify field: a raise always notifies.
    env.ws
        .update_grant(
            &env.caller(&owner),
            asset.id,
            granted.grant.id,
            AssetRole::Editor,
        )
        .await
        .unwrap();

    let rows = shared_rows(env.pool(), asset.id).await;
    assert_eq!(rows.len(), 1, "a PATCH that raises the role writes one row");
    assert_eq!(rows[0].org_id, Some(env.org));
    assert_eq!(rows[0].delivery_mode, "consumer_only");
    assert_eq!(rows[0].target_user_id, Some(mira.id));
    assert_eq!(
        rows[0].payload,
        json!({
            "assetId": asset.id,
            "subjectType": "user",
            "subjectId": mira.id,
            "role": "editor",
            "sharedBy": owner.id,
        })
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_patch_that_lowers_or_keeps_a_role_writes_no_row() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (_mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan").await;

    let granted = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Editor,
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "the new grant wrote its row first"
    );

    env.ws
        .update_grant(
            &env.caller(&owner),
            asset.id,
            granted.grant.id,
            AssetRole::Viewer,
        )
        .await
        .unwrap();
    env.ws
        .update_grant(
            &env.caller(&owner),
            asset.id,
            granted.grant.id,
            AssetRole::Viewer,
        )
        .await
        .unwrap();

    assert_eq!(
        shared_rows(env.pool(), asset.id).await.len(),
        1,
        "a PATCH that lowers or keeps the role writes no row"
    );
    env.finish().await;
}
