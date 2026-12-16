//! Direct grants on one asset (W4-2b, PR A, plan Behaviour 1 to 11): the grant list, create,
//! change and remove, the recipient rules, guests, groups, and the audit and revoke rows. Each test
//! drives the service and checks what the caller sees and what the tables hold afterwards.
//! Written by the test worker before the build; do not edit to make a test pass.

use achilles_auth::OrgRole;
use achilles_contacts::Caller;
use achilles_contacts::user_groups::{CreateUserGroup, UserGroupService};
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::view::AssetAccessRole;
use achilles_workspace::assets::{
    AssetRole, AssetView, CreateAssetInput, CreateGrant, GrantSubjectType, GrantTarget, GrantWrite,
};
use achilles_workspace::lists::View;
use achilles_workspace::spaces::{DefaultAccess, SpaceVisibility};
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{
    Env, Person, asset_ref, check, create_space, insert_member_with_email, new_space, query,
    revoked_outbox_rows, view_space, write_org_tuples,
};

/// A person of `org` with the primary email `<name>@sharing.test`, and that email.
async fn named_in(env: &Env, org: Uuid, role: OrgRole, name: &str) -> (Person, String) {
    let id = Uuid::now_v7();
    let email = format!("{name}@sharing.test");
    insert_member_with_email(env.pool(), org, id, role, &email).await;
    write_org_tuples(env.pool(), org, id, role).await;
    (Person { id, role }, email)
}

/// A person of the env's org; see [`named_in`].
async fn named(env: &Env, role: OrgRole, name: &str) -> (Person, String) {
    named_in(env, env.org, role, name).await
}

/// A second organization, for the other-org cases.
async fn other_org(env: &Env) -> Uuid {
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org)
        .bind("Other Org")
        .execute(env.pool())
        .await
        .unwrap();
    org
}

/// A document `caller` creates, in My Drive or in `space_id`.
async fn new_doc(env: &Env, caller: &Person, title: &str, space_id: Option<Uuid>) -> AssetView {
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

/// One grant `caller` makes on `asset`, through the service.
async fn share(
    env: &Env,
    caller: &Person,
    asset: Uuid,
    target: GrantTarget,
    role: AssetRole,
) -> Result<GrantWrite, WorkspaceError> {
    env.ws
        .create_grant(
            &env.caller(caller),
            asset,
            CreateGrant {
                target,
                role,
                notify: false,
            },
        )
        .await
}

/// A user group of `org`, owned by `owner`, with `members` on its roster.
async fn group(env: &Env, org: Uuid, owner: &Person, name: &str, members: &[Person]) -> Uuid {
    let caller = Caller {
        user_id: owner.id,
        org_id: org,
        role: owner.role,
        request_id: None,
    };
    UserGroupService::new(env.pool().clone())
        .create(
            &caller,
            CreateUserGroup {
                handle: format!("g-{}", Uuid::now_v7().simple()),
                name: name.to_owned(),
                description: String::new(),
                member_ids: members.iter().map(|m| m.id.to_string()).collect(),
            },
        )
        .await
        .unwrap()
        .id
}

/// A person of `org` who was invited and never accepted: their status is `invited`.
async fn invited(env: &Env, name: &str) -> String {
    let (person, email) = named(env, OrgRole::Member, name).await;
    sqlx::query("UPDATE users SET status = 'invited' WHERE id = $1")
        .bind(person.id)
        .execute(env.pool())
        .await
        .unwrap();
    email
}

/// A member of the env's org whose membership is deactivated.
async fn deactivated(env: &Env, name: &str) -> String {
    let (person, email) = named(env, OrgRole::Member, name).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(env.org)
        .bind(person.id)
        .execute(env.pool())
        .await
        .unwrap();
    email
}

/// Rows of `workspace_asset_grants` on `asset`.
async fn grant_rows(pool: &PgPool, asset: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_asset_grants WHERE asset_id = $1")
        .bind(asset)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Audit rows recorded with `action` on `asset`.
async fn audited(pool: &PgPool, action: &str, asset: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = $1 AND object_id = $2")
        .bind(action)
        .bind(asset)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Trashes `asset` in SQL, as the trash flow will.
async fn trash(pool: &PgPool, asset: Uuid) {
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE id = $1",
    )
    .bind(asset)
    .execute(pool)
    .await
    .unwrap();
}

// Behaviour 1: the list.

#[tokio::test]
async fn b1_list_is_newest_first_and_names_each_subject() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let (gus, gus_email) = named(&env, OrgRole::Guest, "gus").await;
    let crew = group(&env, env.org, &owner, "Launch crew", &[mira]).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(gus_email.clone()),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(crew),
        AssetRole::Commenter,
    )
    .await
    .unwrap();

    let list = env
        .ws
        .list_grants(&env.caller(&owner), asset.id, 50, None)
        .await
        .unwrap();
    assert!(list.next_cursor.is_none(), "three grants fit one page");
    let types: Vec<GrantSubjectType> = list
        .data
        .iter()
        .map(|grant| grant.subject.subject_type)
        .collect();
    assert_eq!(
        types,
        [
            GrantSubjectType::Group,
            GrantSubjectType::Guest,
            GrantSubjectType::User
        ],
        "newest first"
    );

    let group_row = &list.data[0];
    assert_eq!(group_row.subject.id, crew);
    assert_eq!(
        group_row.subject.display_name.as_deref(),
        Some("Launch crew")
    );
    assert_eq!(group_row.subject.email, None, "a group has no email");
    assert_eq!(group_row.role, AssetRole::Commenter);

    let guest_row = &list.data[1];
    assert_eq!(guest_row.subject.id, gus.id);
    assert_eq!(guest_row.subject.email.as_deref(), Some(gus_email.as_str()));

    let user_row = &list.data[2];
    assert_eq!(user_row.subject.id, mira.id);
    assert_eq!(user_row.subject.email.as_deref(), Some(mira_email.as_str()));
    assert!(user_row.subject.display_name.is_some());
    assert_eq!(user_row.granted_by, Some(owner.id));
    env.finish().await;
}

#[tokio::test]
async fn b1_a_grant_to_a_deleted_group_still_lists_with_no_name() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let crew = group(&env, env.org, &owner, "Old crew", &[mira]).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(crew),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    UserGroupService::new(env.pool().clone())
        .delete(&env.contacts_caller(&owner), crew)
        .await
        .unwrap();

    let list = env
        .ws
        .list_grants(&env.caller(&owner), asset.id, 50, None)
        .await
        .unwrap();
    assert_eq!(list.data.len(), 1, "the grant stays listed");
    assert_eq!(list.data[0].subject.id, crew);
    assert_eq!(list.data[0].subject.subject_type, GrantSubjectType::Group);
    assert_eq!(list.data[0].subject.display_name, None);
    env.finish().await;
}

#[tokio::test]
async fn b1_a_viewer_gets_403_on_the_list_and_a_stranger_gets_404() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (viewer, viewer_email) = named(&env, OrgRole::Member, "vera").await;
    let (stranger, _) = named(&env, OrgRole::Member, "sam").await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(viewer_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();

    assert!(
        matches!(
            env.ws
                .list_grants(&env.caller(&viewer), asset.id, 50, None)
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a viewer can see the asset but may not share it"
    );
    assert!(
        matches!(
            env.ws
                .list_grants(&env.caller(&stranger), asset.id, 50, None)
                .await,
            Err(WorkspaceError::NotFound)
        ),
        "a caller who cannot view the asset gets not found"
    );
    env.finish().await;
}

#[tokio::test]
async fn b1_the_list_pages_by_limit_and_cursor() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    for name in ["ada", "ben", "cyd"] {
        let (_, email) = named(&env, OrgRole::Member, name).await;
        share(
            &env,
            &owner,
            asset.id,
            GrantTarget::Email(email),
            AssetRole::Viewer,
        )
        .await
        .unwrap();
    }

    let first = env
        .ws
        .list_grants(&env.caller(&owner), asset.id, 2, None)
        .await
        .unwrap();
    assert_eq!(first.data.len(), 2);
    let cursor = first
        .next_cursor
        .clone()
        .expect("three grants and a page of two leave a cursor");
    let second = env
        .ws
        .list_grants(&env.caller(&owner), asset.id, 2, Some(cursor.as_str()))
        .await
        .unwrap();
    assert_eq!(second.data.len(), 1);
    assert!(second.next_cursor.is_none());
    let mut ids: Vec<Uuid> = first
        .data
        .iter()
        .chain(second.data.iter())
        .map(|grant| grant.id)
        .collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 3, "each grant appears on exactly one page");
    env.finish().await;
}

// Behaviour 2: create, and the repeat that sets the role.

#[tokio::test]
async fn b2_a_new_grant_is_created_and_a_repeat_sets_the_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;

    let first = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    assert!(first.created, "the first grant is new");
    assert_eq!(first.grant.subject.id, mira.id);
    assert_eq!(first.grant.role, AssetRole::Viewer);

    let again = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Editor,
    )
    .await
    .unwrap();
    assert!(!again.created, "the subject already held a grant");
    assert_eq!(again.grant.id, first.grant.id, "the same grant row");
    assert_eq!(again.grant.role, AssetRole::Editor);
    assert_eq!(grant_rows(env.pool(), asset.id).await, 1);
    env.finish().await;
}

// Behaviour 3: one answer for every reason a recipient does not resolve.

#[tokio::test]
async fn b3_an_unknown_other_org_invited_or_deactivated_email_gives_one_error() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let outside = other_org(&env).await;
    let (_, outsider) = named_in(&env, outside, OrgRole::Member, "outsider").await;
    let pending = invited(&env, "pending").await;
    let gone = deactivated(&env, "gone").await;

    let mut messages = Vec::new();
    for email in ["nobody@sharing.test".to_owned(), outsider, pending, gone] {
        let err = share(
            &env,
            &owner,
            asset.id,
            GrantTarget::Email(email.clone()),
            AssetRole::Viewer,
        )
        .await
        .expect_err(&format!("{email} must not resolve to a recipient"));
        assert!(matches!(err, WorkspaceError::ShareRecipientNotFound));
        let api = ApiError::from(err);
        assert_eq!(api.code(), ErrorCode::ShareRecipientNotFound);
        messages.push(api.public_message().to_owned());
    }
    assert!(
        messages.windows(2).all(|pair| pair[0] == pair[1]),
        "every reason gives the same message"
    );
    assert_eq!(
        grant_rows(env.pool(), asset.id).await,
        0,
        "a refused share writes nothing"
    );
    env.finish().await;
}

#[tokio::test]
async fn b3_an_unknown_group_and_another_orgs_group_give_the_same_error() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let outside = other_org(&env).await;
    let (outside_owner, _) = named_in(&env, outside, OrgRole::Owner, "foreign-owner").await;
    let foreign = group(&env, outside, &outside_owner, "Foreign crew", &[]).await;

    for group_id in [Uuid::now_v7(), foreign] {
        let err = share(
            &env,
            &owner,
            asset.id,
            GrantTarget::Group(group_id),
            AssetRole::Viewer,
        )
        .await
        .expect_err("a group that is not in this org must not resolve");
        assert!(matches!(err, WorkspaceError::ShareRecipientNotFound));
    }
    assert_eq!(grant_rows(env.pool(), asset.id).await, 0);
    env.finish().await;
}

#[tokio::test]
async fn b3_an_email_in_another_case_or_compatibility_form_resolves() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (ada, _) = named(&env, OrgRole::Member, "ada.lovelace").await;

    let first = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email("  ADA.Lovelace@Sharing.TEST ".to_owned()),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    assert!(first.created);
    assert_eq!(
        first.grant.subject.id, ada.id,
        "trimmed and lowercased, it finds the member"
    );

    // U+FF41 is a fullwidth "a"; NFKC maps it to "a", so it names the same person.
    let second = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email("\u{FF41}da.lovelace@sharing.test".to_owned()),
        AssetRole::Editor,
    )
    .await
    .unwrap();
    assert!(
        !second.created,
        "the compatibility form names the same subject"
    );
    assert_eq!(second.grant.id, first.grant.id);
    env.finish().await;
}

// Behaviour 4: a guest email is a guest subject.

#[tokio::test]
async fn b4_a_guest_email_names_a_guest_subject_and_a_member_email_a_user_subject() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let (gus, gus_email) = named(&env, OrgRole::Guest, "gus").await;

    let for_member = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    let for_guest = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(gus_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    assert_eq!(
        for_member.grant.subject.subject_type,
        GrantSubjectType::User
    );
    assert_eq!(for_member.grant.subject.id, mira.id);
    assert_eq!(
        for_guest.grant.subject.subject_type,
        GrantSubjectType::Guest
    );
    assert_eq!(for_guest.grant.subject.id, gus.id);
    env.finish().await;
}

// Behaviour 5: the owner is never a grant subject.

#[tokio::test]
async fn b5_the_owner_as_recipient_is_a_conflict() {
    let env = Env::new().await;
    let (owner, owner_email) = named(&env, OrgRole::Owner, "olive").await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;

    let err = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(owner_email),
        AssetRole::Editor,
    )
    .await
    .expect_err("the owner already has full access");
    assert!(matches!(err, WorkspaceError::Conflict(_)));
    assert_eq!(grant_rows(env.pool(), asset.id).await, 0);
    env.finish().await;
}

// Behaviour 6: a grant never exceeds the caller's own role. Only a Space editor or manager can
// share a Space asset (a My Drive asset is shared by its owner alone), and a company member's
// role follows the Space default. So the refusal below is the `canShare` refusal, and the editor
// cap has no reachable case yet.

#[tokio::test]
async fn b6_a_space_editor_may_grant_editor_and_a_space_viewer_may_not_grant() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let mut edit = new_space("Shared drafts", SpaceVisibility::Company);
    edit.default_access = Some(DefaultAccess::Edit);
    let edit_space = create_space(&env, &owner, edit).await;
    let read_space = create_space(&env, &owner, view_space("Read only")).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let (_, ben_email) = named(&env, OrgRole::Member, "ben").await;
    let in_edit = new_doc(&env, &owner, "Edit draft", Some(edit_space.id)).await;
    let in_read = new_doc(&env, &owner, "Read draft", Some(read_space.id)).await;

    // A company member is an editor of the edit Space, so the editor grant is allowed.
    let granted = share(
        &env,
        &mira,
        in_edit.id,
        GrantTarget::Email(ben_email.clone()),
        AssetRole::Editor,
    )
    .await
    .unwrap();
    assert_eq!(granted.grant.role, AssetRole::Editor);

    // A company member is only a viewer of the read Space, so may not share an asset there.
    assert!(
        matches!(
            share(
                &env,
                &mira,
                in_read.id,
                GrantTarget::Email(ben_email),
                AssetRole::Viewer
            )
            .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a viewer of the Space may not grant access"
    );
    env.finish().await;
}

// Behaviour 7: PATCH and DELETE need canShare, except that a grantee may leave.

#[tokio::test]
async fn b7_a_grantee_may_leave_but_not_change_or_remove_another_grant() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let (_, ben_email) = named(&env, OrgRole::Member, "ben").await;
    let mira_grant = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    let ben_grant = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(ben_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    let mira_caller = env.caller(&mira);

    assert!(
        matches!(
            env.ws
                .update_grant(
                    &mira_caller,
                    asset.id,
                    mira_grant.grant.id,
                    AssetRole::Editor
                )
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a grantee may not raise their own role"
    );
    assert!(
        matches!(
            env.ws
                .delete_grant(&mira_caller, asset.id, ben_grant.grant.id)
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a grantee may not remove someone else's grant"
    );
    assert_eq!(
        grant_rows(env.pool(), asset.id).await,
        2,
        "the refused writes changed nothing"
    );

    env.ws
        .delete_grant(&mira_caller, asset.id, mira_grant.grant.id)
        .await
        .unwrap();
    assert_eq!(
        grant_rows(env.pool(), asset.id).await,
        1,
        "a grantee may leave"
    );
    env.finish().await;
}

// Behaviour 8: guests never share, and a guest owner has no share right.

#[tokio::test]
async fn b8_a_guest_is_refused_every_grant_write_and_the_list_even_on_an_asset_they_own() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let guest = env.person(OrgRole::Guest).await;
    let (_, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let (_, guest_email) = named(&env, OrgRole::Guest, "gus").await;
    let guest_own = new_doc(&env, &guest, "Guest notes", None).await;
    let owner_doc = new_doc(&env, &owner, "Q3 plan", None).await;
    let mira_grant = share(
        &env,
        &owner,
        owner_doc.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    let guest_grant = share(
        &env,
        &owner,
        owner_doc.id,
        GrantTarget::Email(guest_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    let guest_caller = env.caller(&guest);

    for asset in [guest_own.id, owner_doc.id] {
        assert!(
            matches!(
                env.ws.list_grants(&guest_caller, asset, 50, None).await,
                Err(WorkspaceError::PermissionDenied)
            ),
            "a guest may not list grants"
        );
        assert!(
            matches!(
                share(
                    &env,
                    &guest,
                    asset,
                    GrantTarget::Email(mira_email.clone()),
                    AssetRole::Viewer
                )
                .await,
                Err(WorkspaceError::PermissionDenied)
            ),
            "a guest may not create a grant"
        );
    }
    assert!(
        matches!(
            env.ws
                .update_grant(
                    &guest_caller,
                    owner_doc.id,
                    mira_grant.grant.id,
                    AssetRole::Editor
                )
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a guest may not change a grant"
    );
    assert!(
        matches!(
            env.ws
                .delete_grant(&guest_caller, owner_doc.id, mira_grant.grant.id)
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a guest may not remove a grant"
    );
    assert!(
        matches!(
            env.ws
                .delete_grant(&guest_caller, owner_doc.id, guest_grant.grant.id)
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a guest may not leave a grant either: every grant write is refused"
    );
    assert_eq!(
        grant_rows(env.pool(), owner_doc.id).await,
        2,
        "nothing a guest sent changed the grants"
    );
    env.finish().await;
}

#[tokio::test]
async fn b8_a_guest_owner_is_shown_no_share_right() {
    let env = Env::new().await;
    let guest = env.person(OrgRole::Guest).await;
    let own = new_doc(&env, &guest, "Guest notes", None).await;

    let view = env.ws.get_asset(&env.caller(&guest), own.id).await.unwrap();
    assert_eq!(view.access.role, AssetAccessRole::Owner);
    assert!(
        !view.access.can_share,
        "a guest owner may not share, even their own asset"
    );
    env.finish().await;
}

// Behaviour 9: a trashed asset refuses a grant write.

#[tokio::test]
async fn b9_a_trashed_asset_refuses_a_grant_write_and_writes_nothing() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Old draft", None).await;
    let (_, mira_email) = named(&env, OrgRole::Member, "mira").await;
    trash(env.pool(), asset.id).await;

    let err = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await
    .expect_err("a trashed asset takes no grant");
    assert!(matches!(err, WorkspaceError::AssetTrashed));
    assert_eq!(grant_rows(env.pool(), asset.id).await, 0);
    env.finish().await;
}

// Behaviour 10: every grant write is audited, and a removed or lowered grant revokes.

#[tokio::test]
async fn b10_a_new_grant_appends_one_asset_shared_row_and_the_tuple_grant() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (_, mira_email) = named(&env, OrgRole::Member, "mira").await;

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    assert_eq!(
        audited(env.pool(), "workspace.asset_shared", asset.id).await,
        1
    );
    assert!(
        audited(env.pool(), "permission.granted", asset.id).await >= 1,
        "the tuple writer records the grant tuples too"
    );
    env.finish().await;
}

#[tokio::test]
async fn b10_a_lowered_grant_appends_share_changed_and_a_permission_revoked_row() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (_, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let grant = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Editor,
    )
    .await
    .unwrap();
    let revoked_before = revoked_outbox_rows(env.pool(), env.org).await;

    let lowered = env
        .ws
        .update_grant(
            &env.caller(&owner),
            asset.id,
            grant.grant.id,
            AssetRole::Viewer,
        )
        .await
        .unwrap();
    assert_eq!(lowered.role, AssetRole::Viewer);
    assert_eq!(
        audited(env.pool(), "workspace.asset_share_changed", asset.id).await,
        1
    );
    assert!(
        revoked_outbox_rows(env.pool(), env.org).await > revoked_before,
        "lowering removes the editor and commenter tuples, and each removal writes permission.revoked"
    );
    env.finish().await;
}

#[tokio::test]
async fn b10_a_removed_grant_appends_asset_unshared_and_a_permission_revoked_row() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (_, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let grant = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    let revoked_before = revoked_outbox_rows(env.pool(), env.org).await;

    env.ws
        .delete_grant(&env.caller(&owner), asset.id, grant.grant.id)
        .await
        .unwrap();
    assert_eq!(grant_rows(env.pool(), asset.id).await, 0);
    assert_eq!(
        audited(env.pool(), "workspace.asset_unshared", asset.id).await,
        1
    );
    assert!(revoked_outbox_rows(env.pool(), env.org).await > revoked_before);
    env.finish().await;
}

// Behaviour 11: a group grant gives every member the role, and a guest is never reached.

#[tokio::test]
async fn b11_group_editors_and_commenters_pass_check_and_see_the_asset_in_shared_with_me() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (ana, _) = named(&env, OrgRole::Member, "ana").await;
    let (ben, _) = named(&env, OrgRole::Member, "ben").await;
    let (cam, _) = named(&env, OrgRole::Member, "cam").await;
    let editors = group(&env, env.org, &owner, "Editors", &[ana, ben]).await;
    let readers = group(&env, env.org, &owner, "Readers", &[cam]).await;
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(editors),
        AssetRole::Editor,
    )
    .await
    .unwrap();
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(readers),
        AssetRole::Commenter,
    )
    .await
    .unwrap();

    let target = asset_ref(asset.id);
    for person in [ana, ben] {
        assert!(
            check(&env, &person, "editor", &target).await,
            "a group editor holds editor"
        );
        assert!(
            check(&env, &person, "viewer", &target).await,
            "a group editor holds viewer"
        );
    }
    assert!(
        check(&env, &cam, "commenter", &target).await,
        "a group commenter holds commenter"
    );
    assert!(
        check(&env, &cam, "viewer", &target).await,
        "a group commenter holds viewer"
    );
    assert!(
        !check(&env, &cam, "editor", &target).await,
        "a commenter group does not confer editor"
    );

    for person in [ana, ben, cam] {
        let page = env
            .ws
            .list_assets(&env.caller(&person), &query(View::SharedWithMe), None)
            .await
            .unwrap();
        assert!(
            page.data.iter().any(|shared| shared.id == asset.id),
            "the asset appears in each member's Shared with Me"
        );
    }
    env.finish().await;
}

#[tokio::test]
async fn b11_a_group_grant_shows_the_members_role_in_the_asset_view() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (ana, _) = named(&env, OrgRole::Member, "ana").await;
    let (cam, _) = named(&env, OrgRole::Member, "cam").await;
    let editors = group(&env, env.org, &owner, "Editors", &[ana]).await;
    let readers = group(&env, env.org, &owner, "Readers", &[cam]).await;
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(editors),
        AssetRole::Editor,
    )
    .await
    .unwrap();
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(readers),
        AssetRole::Commenter,
    )
    .await
    .unwrap();

    let ana_view = env.ws.get_asset(&env.caller(&ana), asset.id).await.unwrap();
    assert_eq!(ana_view.access.role, AssetAccessRole::Editor);
    assert!(ana_view.access.can_rename, "an editor may rename");

    let cam_view = env.ws.get_asset(&env.caller(&cam), asset.id).await.unwrap();
    assert_eq!(cam_view.access.role, AssetAccessRole::Commenter);
    assert!(!cam_view.access.can_rename, "a commenter may not rename");
    env.finish().await;
}

#[tokio::test]
async fn b11_a_guest_is_never_reached_by_a_group_grant() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = new_doc(&env, &owner, "Q3 plan", None).await;
    let (gus, _) = named(&env, OrgRole::Guest, "gus").await;
    let (ben, _) = named(&env, OrgRole::Member, "ben").await;
    let crew = group(&env, env.org, &owner, "Launch crew", &[ben]).await;

    let joined = UserGroupService::new(env.pool().clone())
        .add_member(&env.contacts_caller(&owner), crew, &gus.id.to_string())
        .await;
    assert!(joined.is_err(), "a guest is not an eligible group member");

    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Group(crew),
        AssetRole::Editor,
    )
    .await
    .unwrap();
    assert!(!check(&env, &gus, "viewer", &asset_ref(asset.id)).await);
    let page = env
        .ws
        .list_assets(&env.caller(&gus), &query(View::SharedWithMe), None)
        .await
        .unwrap();
    assert!(!page.data.iter().any(|shared| shared.id == asset.id));
    assert!(
        matches!(
            env.ws.get_asset(&env.caller(&gus), asset.id).await,
            Err(WorkspaceError::NotFound)
        ),
        "a group grant does not let a guest see the asset"
    );
    env.finish().await;
}

// Behaviour 12: nobody grants themselves. A grant whose subject is the caller is refused with
// `share_self_grant`; leaving one's own grant and grants to a group the caller is in stay allowed.

#[tokio::test]
async fn b12_a_space_editor_may_not_grant_themselves() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let mut edit = new_space("Shared drafts", SpaceVisibility::Company);
    edit.default_access = Some(DefaultAccess::Edit);
    let edit_space = create_space(&env, &owner, edit).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Edit draft", Some(edit_space.id)).await;

    assert!(
        matches!(
            share(
                &env,
                &mira,
                asset.id,
                GrantTarget::Email(mira_email),
                AssetRole::Viewer
            )
            .await,
            Err(WorkspaceError::ShareSelfGrant)
        ),
        "a Space editor may not grant access to their own email"
    );
    assert_eq!(
        grant_rows(env.pool(), asset.id).await,
        0,
        "the refused grant wrote no grant row"
    );
    assert_eq!(
        audited(env.pool(), "workspace.asset_shared", asset.id).await,
        0,
        "the refused grant wrote no workspace.asset_shared row"
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_space_editor_may_not_raise_their_own_grant() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let mut edit = new_space("Shared drafts", SpaceVisibility::Company);
    edit.default_access = Some(DefaultAccess::Edit);
    let edit_space = create_space(&env, &owner, edit).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Edit draft", Some(edit_space.id)).await;
    let mira_grant = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email.clone()),
        AssetRole::Viewer,
    )
    .await
    .unwrap();
    let mira_caller = env.caller(&mira);

    assert!(
        matches!(
            env.ws
                .update_grant(
                    &mira_caller,
                    asset.id,
                    mira_grant.grant.id,
                    AssetRole::Editor
                )
                .await,
            Err(WorkspaceError::ShareSelfGrant)
        ),
        "a Space editor may not raise their own grant"
    );
    assert!(
        matches!(
            share(
                &env,
                &mira,
                asset.id,
                GrantTarget::Email(mira_email),
                AssetRole::Editor
            )
            .await,
            Err(WorkspaceError::ShareSelfGrant)
        ),
        "a Space editor may not set their own role through a repeat grant"
    );
    let grants = env
        .ws
        .list_grants(&env.caller(&owner), asset.id, 50, None)
        .await
        .unwrap();
    assert_eq!(grants.data.len(), 1, "the refused writes changed no grant");
    assert_eq!(
        grants.data[0].role,
        AssetRole::Viewer,
        "her grant stays a viewer"
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_grant_to_a_group_that_includes_the_caller_is_allowed() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let mut edit = new_space("Shared drafts", SpaceVisibility::Company);
    edit.default_access = Some(DefaultAccess::Edit);
    let edit_space = create_space(&env, &owner, edit).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Edit draft", Some(edit_space.id)).await;
    let crew = group(
        &env,
        env.org,
        &owner,
        "Launch crew",
        std::slice::from_ref(&mira),
    )
    .await;

    let written = env
        .ws
        .create_grant(
            &env.caller(&mira),
            asset.id,
            CreateGrant {
                target: GrantTarget::Group(crew),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap();
    assert!(written.created, "a group grant is new");
    assert_eq!(written.grant.subject.subject_type, GrantSubjectType::Group);
    assert_eq!(written.grant.role, AssetRole::Viewer);
    env.finish().await;
}

#[tokio::test]
async fn b12_a_grant_from_someone_else_outlives_space_membership() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let mut input = new_space("Leadership", SpaceVisibility::Private);
    input.member_ids = vec![mira.id];
    let leadership = create_space(&env, &owner, input).await;
    let asset = new_doc(&env, &owner, "Board notes", Some(leadership.id)).await;
    share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();

    env.ws
        .remove_space_member(&env.caller(&owner), leadership.id, mira.id)
        .await
        .unwrap();
    assert!(
        check(&env, &mira, "viewer", &asset_ref(asset.id)).await,
        "the grant the owner made still lets her view the asset"
    );
    let view = env
        .ws
        .get_asset(&env.caller(&mira), asset.id)
        .await
        .unwrap();
    assert!(
        !view.access.can_share,
        "she may not share an asset she only holds a viewer grant on"
    );
    env.finish().await;
}

#[tokio::test]
async fn b12_a_space_editor_may_still_leave_their_own_grant() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let mut edit = new_space("Shared drafts", SpaceVisibility::Company);
    edit.default_access = Some(DefaultAccess::Edit);
    let edit_space = create_space(&env, &owner, edit).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = new_doc(&env, &owner, "Edit draft", Some(edit_space.id)).await;
    let mira_grant = share(
        &env,
        &owner,
        asset.id,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await
    .unwrap();

    env.ws
        .delete_grant(&env.caller(&mira), asset.id, mira_grant.grant.id)
        .await
        .unwrap();
    assert_eq!(
        grant_rows(env.pool(), asset.id).await,
        0,
        "a Space editor left their own grant"
    );
    env.finish().await;
}
