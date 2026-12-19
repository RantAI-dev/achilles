//! Share links on one asset (W4-2b, PR C, plan Behaviour 15 to 23): create, list, change and
//! revoke, the two open paths, the use rows, the `share_link.revoked` outbox row and its aggregate
//! handler, the audit rows, and the revoke race. Each test drives the service and checks what the
//! caller sees and what the tables hold afterwards.
//! Written by the test worker before the build; do not edit to make a test pass.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use achilles_auth::{OrgRole, new_token};
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_db::outbox::{ClaimedOutboxRow, DeliveryMode, OutboxAggregateHandler};
use achilles_workspace::assets::{
    AssetRole, AssetView, CreateAssetInput, CreateGrant, GrantTarget,
};
use achilles_workspace::share_links::access::{link_access, link_access_by_id};
use achilles_workspace::share_links::{
    CreateShareLink, CreatedShareLink, LinkAudience, ShareLinkOutboxHandler, ShareLinkStatus,
    UpdateShareLink,
};
use achilles_workspace::spaces::{DefaultAccess, SpaceMemberRole, SpaceVisibility};
use achilles_workspace::{WorkspaceCaller, WorkspaceContext, WorkspaceError, WorkspaceHooks};
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{
    Env, Person, count_by_id, create_space, insert_member_with_email, new_space, view_space,
    write_org_tuples,
};

/// An active person of the env's org with the primary email `<name>@links.test`, and that email.
async fn named(env: &Env, role: OrgRole, name: &str) -> (Person, String) {
    let id = Uuid::now_v7();
    let email = format!("{name}@links.test");
    insert_member_with_email(env.pool(), env.org, id, role, &email).await;
    write_org_tuples(env.pool(), env.org, id, role).await;
    (Person { id, role }, email)
}

/// A member of another organization, and that organization.
async fn other_org_member(env: &Env) -> (Uuid, Person) {
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org)
        .bind("Other Org")
        .execute(env.pool())
        .await
        .unwrap();
    let id = Uuid::now_v7();
    let email = format!("{}@other.links.test", id.simple());
    insert_member_with_email(env.pool(), org, id, OrgRole::Member, &email).await;
    write_org_tuples(env.pool(), org, id, OrgRole::Member).await;
    (
        org,
        Person {
            id,
            role: OrgRole::Member,
        },
    )
}

/// The caller a person of `org` sends with; `env.caller` covers the env's own org.
fn caller_in(org: Uuid, person: &Person) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: person.id,
        org_id: org,
        role: person.role,
        request_id: None,
    }
}

/// A document `caller` creates, in My Drive or in `space_id`.
async fn doc(env: &Env, caller: &Person, title: &str, space_id: Option<Uuid>) -> AssetView {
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

/// Gives `who` a direct grant of `role` on `asset`, through the grant service.
async fn grant(env: &Env, owner: &Person, asset: Uuid, email: &str, role: AssetRole) {
    env.ws
        .create_grant(
            &env.caller(owner),
            asset,
            CreateGrant {
                target: GrantTarget::Email(email.to_owned()),
                role,
                notify: false,
            },
        )
        .await
        .unwrap();
}

/// A members link input with no expiry.
fn input(role: AssetRole) -> CreateShareLink {
    CreateShareLink {
        role,
        audience: LinkAudience::Members,
        expires_at: None,
    }
}

/// `caller` creates one link on `asset`.
async fn create(
    env: &Env,
    caller: &Person,
    asset: Uuid,
    input: CreateShareLink,
) -> Result<CreatedShareLink, WorkspaceError> {
    env.ws
        .create_share_link(&env.caller(caller), asset, input)
        .await
}

/// `caller` creates one members link with `role` and no expiry, and it succeeds.
async fn link(env: &Env, caller: &Person, asset: Uuid, role: AssetRole) -> CreatedShareLink {
    create(env, caller, asset, input(role)).await.unwrap()
}

/// `caller` opens `token` through the service.
async fn open(
    env: &Env,
    caller: &Person,
    token: &str,
) -> Result<achilles_workspace::share_links::access::OpenedShareLink, WorkspaceError> {
    env.ws.open_share_link(&env.caller(caller), token).await
}

/// An RFC 3339 instant `offset` from the database clock, such as "365 days" or "-1 hour".
async fn instant(pool: &PgPool, offset: &str) -> String {
    sqlx::query_scalar(
        "SELECT to_char((now() + $1::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')",
    )
        .bind(offset)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Runs one `UPDATE ... WHERE id = $1` on a link, with the time set in SQL.
async fn set_link(pool: &PgPool, link: Uuid, sql: &'static str) {
    sqlx::query(sql).bind(link).execute(pool).await.unwrap();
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

/// Whether `err` is a 400 invalid_request whose field error names `field`.
fn invalid_on(err: &WorkspaceError, field: &str) -> bool {
    matches!(err, WorkspaceError::Invalid(errors) if errors.iter().any(|e| e.field == field))
}

/// Audit rows of `action` whose metadata names `link` as `shareLinkId`.
async fn audit_rows(pool: &PgPool, action: &str, link: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE action = $1 AND metadata->>'shareLinkId' = $2",
    )
    .bind(action)
    .bind(link.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The `share_link.revoked` outbox rows of `link` as (delivery mode, aggregate type, reason).
async fn revoked_rows(pool: &PgPool, link: Uuid) -> Vec<(String, String, Option<String>)> {
    sqlx::query_as(
        "SELECT delivery_mode, aggregate_type, payload->>'reason' FROM outbox_events \
         WHERE event_type = 'share_link.revoked' AND aggregate_id = $1 ORDER BY created_at, id",
    )
    .bind(link)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Rows of `workspace_share_link_uses` for `link`.
async fn use_rows(pool: &PgPool, link: Uuid) -> i64 {
    count_by_id(
        pool,
        "SELECT count(*) FROM workspace_share_link_uses WHERE link_id = $1",
        link,
    )
    .await
}

/// `first_used_at` and `last_used_at` of one use row, as the database writes them.
async fn use_times(pool: &PgPool, link: Uuid, user: Uuid) -> (String, String) {
    sqlx::query_as(
        "SELECT first_used_at::text, last_used_at::text FROM workspace_share_link_uses \
         WHERE link_id = $1 AND user_id = $2",
    )
    .bind(link)
    .bind(user)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The status of `link` in the list of `asset`, as `caller` sees it.
async fn status_in_list(env: &Env, caller: &Person, asset: Uuid, link: Uuid) -> ShareLinkStatus {
    let list = env
        .ws
        .list_share_links(&env.caller(caller), asset, 50, None)
        .await
        .unwrap();
    list.data
        .iter()
        .find(|row| row.id == link)
        .map(|row| row.status)
        .unwrap()
}

// Behaviour 15: create.

#[tokio::test]
async fn b15_create_returns_a_43_character_token_and_its_url() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;

    let created = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    assert_eq!(created.token.len(), 43, "32 bytes as unpadded base64url");
    assert!(
        created
            .token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "the token is base64url"
    );
    assert_eq!(created.url, format!("/share/{}", created.token));
    assert_eq!(created.link.asset_id, asset.id);
    assert_eq!(created.link.role, AssetRole::Viewer);
    assert_eq!(created.link.audience, LinkAudience::Members);
    assert_eq!(created.link.created_by, owner.id);
    assert_eq!(created.link.status, ShareLinkStatus::Live);
    assert!(created.link.expires_at.is_none());
    env.finish().await;
}

#[tokio::test]
async fn b15_only_the_sha256_of_the_token_is_stored() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let created = link(&env, &owner, asset.id, AssetRole::Viewer).await;

    let is_sha256: bool = sqlx::query_scalar(
        "SELECT token_hash = sha256(convert_to($1, 'UTF8')) FROM workspace_share_links WHERE id = $2",
    )
    .bind(&created.token)
    .bind(created.link.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert!(is_sha256, "token_hash is the sha256 of the token");

    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_share_links WHERE strpos(row_to_json(workspace_share_links)::text, $1) > 0",
    )
    .bind(&created.token)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(leaked, 0, "no column of the link row holds the token");
    env.finish().await;
}

#[tokio::test]
async fn b15_a_caller_who_cannot_share_gets_no_link_at_any_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let read_only = create_space(&env, &owner, view_space("Read only")).await;
    let in_read = doc(&env, &owner, "Read draft", Some(read_only.id)).await;

    // mira is a viewer of the Read only Space and cannot share there, so no role is allowed.
    for role in [AssetRole::Viewer, AssetRole::Commenter, AssetRole::Editor] {
        let err = create(&env, &mira, in_read.id, input(role))
            .await
            .expect_err("a caller who cannot share creates no link");
        assert!(matches!(err, WorkspaceError::PermissionDenied));
    }
    env.finish().await;
}

#[tokio::test]
async fn b15_a_space_editor_may_create_a_link_at_their_own_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut edit = new_space("Shared drafts", SpaceVisibility::Company);
    edit.default_access = Some(DefaultAccess::Edit);
    let edit_space = create_space(&env, &owner, edit).await;
    let in_edit = doc(&env, &owner, "Edit draft", Some(edit_space.id)).await;

    // In an edit Space mira is an editor, so an editor link is the most her own role allows.
    let created = create(&env, &mira, in_edit.id, input(AssetRole::Editor))
        .await
        .unwrap();
    assert_eq!(created.link.role, AssetRole::Editor);
    env.finish().await;
}

#[tokio::test]
async fn b15_a_guest_is_refused_create_list_and_change() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let guest = env.person(OrgRole::Guest).await;
    let own_guest_doc = doc(&env, &guest, "Guest notes", None).await;
    let owner_doc = doc(&env, &owner, "Q3 plan", None).await;
    let created = link(&env, &owner, owner_doc.id, AssetRole::Viewer).await;

    let err = create(&env, &guest, own_guest_doc.id, input(AssetRole::Viewer))
        .await
        .expect_err("a guest creates no link, even on an asset they own");
    assert!(matches!(err, WorkspaceError::PermissionDenied));

    let err = env
        .ws
        .list_share_links(&env.caller(&guest), owner_doc.id, 50, None)
        .await
        .expect_err("a guest lists no links");
    assert!(matches!(err, WorkspaceError::PermissionDenied));

    let err = env
        .ws
        .update_share_link(
            &env.caller(&guest),
            owner_doc.id,
            created.link.id,
            UpdateShareLink {
                role: Some(AssetRole::Editor),
                expires_at: None,
            },
        )
        .await
        .expect_err("a guest changes no link");
    assert!(matches!(err, WorkspaceError::PermissionDenied));
    env.finish().await;
}

#[tokio::test]
async fn b15_an_expiry_in_the_past_or_now_is_refused_on_expires_at() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;

    for offset in ["-1 hour", "0 seconds"] {
        let at = instant(env.pool(), offset).await;
        let err = create(
            &env,
            &owner,
            asset.id,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: Some(at),
            },
        )
        .await
        .expect_err("an expiry at or before now is refused");
        assert!(invalid_on(&err, "/expiresAt"), "{offset}: {err:?}");
        assert_eq!(ApiError::from(err).code(), ErrorCode::InvalidRequest);
    }
    env.finish().await;
}

#[tokio::test]
async fn b15_an_expiry_over_365_days_ahead_is_refused_and_exactly_365_days_is_accepted() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;

    let too_far = instant(env.pool(), "366 days").await;
    let err = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(too_far),
        },
    )
    .await
    .expect_err("more than 365 days ahead is refused");
    assert!(invalid_on(&err, "/expiresAt"));

    let limit = instant(env.pool(), "365 days").await;
    let accepted = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(limit),
        },
    )
    .await
    .unwrap();
    assert!(accepted.link.expires_at.is_some());
    env.finish().await;
}

#[tokio::test]
async fn b15_expires_at_is_refused_unless_rfc_3339_with_an_offset() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    // A valid future time with no offset: PostgreSQL reads it in the session zone, so only the
    // shape check refuses it.
    let no_offset: String = sqlx::query_scalar(
        "SELECT to_char((now() + interval '2 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS')",
    )
    .fetch_one(env.pool())
    .await
    .unwrap();

    // PostgreSQL reads "tomorrow" as a time too; the API takes only RFC 3339 with an offset.
    for raw in ["tomorrow", no_offset.as_str()] {
        let err = create(
            &env,
            &owner,
            asset.id,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: Some(raw.to_owned()),
            },
        )
        .await
        .expect_err("a value that is not RFC 3339 with an offset is refused");
        assert!(invalid_on(&err, "/expiresAt"), "{raw}: {err:?}");
        assert_eq!(ApiError::from(err).code(), ErrorCode::InvalidRequest);
    }

    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let err = env
        .ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: None,
                expires_at: Some(Some("tomorrow".to_owned())),
            },
        )
        .await
        .expect_err("a change refuses the same values as a create");
    assert!(invalid_on(&err, "/expiresAt"), "{err:?}");
    env.finish().await;
}

#[tokio::test]
async fn b15_an_rfc_3339_expiry_with_z_or_an_offset_is_accepted() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let with_z = instant(env.pool(), "2 days").await;
    assert!(
        with_z.ends_with('Z'),
        "the test value is RFC 3339: {with_z}"
    );
    let accepted = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(with_z),
        },
    )
    .await
    .unwrap();
    assert!(accepted.link.expires_at.is_some());

    // The same instant written with a +05:30 offset: two days minus five and a half hours is still
    // in the future.
    let with_offset: String = sqlx::query_scalar(
        "SELECT to_char((now() + interval '2 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"+05:30\"')",
    )
    .fetch_one(env.pool())
    .await
    .unwrap();
    let accepted = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(with_offset),
        },
    )
    .await
    .unwrap();
    assert!(accepted.link.expires_at.is_some());
    env.finish().await;
}

#[tokio::test]
async fn b15_the_21st_live_link_on_an_asset_is_a_conflict() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    for _ in 0..20 {
        link(&env, &owner, asset.id, AssetRole::Viewer).await;
    }

    let err = create(&env, &owner, asset.id, input(AssetRole::Viewer))
        .await
        .expect_err("the 21st live link is refused");
    assert!(matches!(err, WorkspaceError::Conflict(_)));
    assert_eq!(ApiError::from(err).code(), ErrorCode::Conflict);

    // The cap is per asset: another asset has its own 20.
    let other = doc(&env, &owner, "Other plan", None).await;
    link(&env, &owner, other.id, AssetRole::Viewer).await;
    env.finish().await;
}

#[tokio::test]
async fn b15_an_expired_or_revoked_link_frees_a_slot() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let mut ids = Vec::new();
    for _ in 0..20 {
        ids.push(
            link(&env, &owner, asset.id, AssetRole::Viewer)
                .await
                .link
                .id,
        );
    }
    let full = create(&env, &owner, asset.id, input(AssetRole::Viewer)).await;
    assert!(matches!(full, Err(WorkspaceError::Conflict(_))));

    // Time passes: the first link expires, and its slot is free again.
    set_link(
        env.pool(),
        ids[0],
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 second' WHERE id = $1",
    )
    .await;
    link(&env, &owner, asset.id, AssetRole::Viewer).await;

    // A revoke frees a slot too.
    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, ids[1])
        .await
        .unwrap();
    link(&env, &owner, asset.id, AssetRole::Viewer).await;
    env.finish().await;
}

// Behaviour 16: list.

#[tokio::test]
async fn b16_the_list_shows_live_expired_revoked_and_creator_inactive() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(&env, &owner, private).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let deal = doc(&env, &owner, "Deal memo", Some(room.id)).await;

    let live = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let expired = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let revoked = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let inactive = link(&env, &mira, deal.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        expired.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, revoked.link.id)
        .await
        .unwrap();
    // Removing mira from the Space ends her right to share the memo.
    env.ws
        .remove_space_member(&env.caller(&owner), room.id, mira.id)
        .await
        .unwrap();

    assert_eq!(
        status_in_list(&env, &owner, asset.id, live.link.id).await,
        ShareLinkStatus::Live
    );
    assert_eq!(
        status_in_list(&env, &owner, asset.id, expired.link.id).await,
        ShareLinkStatus::Expired
    );
    assert_eq!(
        status_in_list(&env, &owner, asset.id, revoked.link.id).await,
        ShareLinkStatus::Revoked
    );
    assert_eq!(
        status_in_list(&env, &owner, deal.id, inactive.link.id).await,
        ShareLinkStatus::CreatorInactive
    );
    env.finish().await;
}

#[tokio::test]
async fn b16_a_creator_demoted_from_manager_is_creator_inactive() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(&env, &owner, private).await;
    let deal = doc(&env, &owner, "Deal memo", Some(room.id)).await;
    let made = link(&env, &mira, deal.id, AssetRole::Viewer).await;
    assert_eq!(
        status_in_list(&env, &owner, deal.id, made.link.id).await,
        ShareLinkStatus::Live
    );

    env.ws
        .set_space_member(
            &env.caller(&owner),
            room.id,
            mira.id,
            SpaceMemberRole::Member,
        )
        .await
        .unwrap();
    assert_eq!(
        status_in_list(&env, &owner, deal.id, made.link.id).await,
        ShareLinkStatus::CreatorInactive
    );
    env.finish().await;
}

#[tokio::test]
async fn b16_the_list_needs_can_share_a_viewer_gets_403_and_a_stranger_404() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (viewer, viewer_email) = named(&env, OrgRole::Member, "viewer").await;
    let stranger = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    grant(&env, &owner, asset.id, &viewer_email, AssetRole::Viewer).await;
    link(&env, &owner, asset.id, AssetRole::Viewer).await;

    let err = env
        .ws
        .list_share_links(&env.caller(&viewer), asset.id, 50, None)
        .await
        .expect_err("a viewer cannot share, so cannot list");
    assert!(matches!(err, WorkspaceError::PermissionDenied));

    let err = env
        .ws
        .list_share_links(&env.caller(&stranger), asset.id, 50, None)
        .await
        .expect_err("a stranger cannot see the asset");
    assert!(matches!(err, WorkspaceError::NotFound));
    env.finish().await;
}

// Behaviour 17: change and revoke.

#[tokio::test]
async fn b17_a_change_needs_can_share_and_the_same_expiry_rules_as_create() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (viewer, viewer_email) = named(&env, OrgRole::Member, "viewer").await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    grant(&env, &owner, asset.id, &viewer_email, AssetRole::Viewer).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;

    let err = env
        .ws
        .update_share_link(
            &env.caller(&viewer),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: Some(AssetRole::Editor),
                expires_at: None,
            },
        )
        .await
        .expect_err("a viewer cannot change a link");
    assert!(matches!(err, WorkspaceError::PermissionDenied));

    let past = instant(env.pool(), "-1 hour").await;
    let err = env
        .ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: None,
                expires_at: Some(Some(past)),
            },
        )
        .await
        .expect_err("a past expiry is refused on change too");
    assert!(invalid_on(&err, "/expiresAt"));
    env.finish().await;
}

#[tokio::test]
async fn b17_lowering_the_role_writes_one_revoked_row_with_reason_role_lowered() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Editor).await;

    let changed = env
        .ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: Some(AssetRole::Viewer),
                expires_at: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(changed.role, AssetRole::Viewer);

    let rows = revoked_rows(env.pool(), made.link.id).await;
    assert_eq!(
        rows,
        [(
            DeliveryMode::Aggregate.as_str().to_owned(),
            "workspace_share_link".to_owned(),
            Some("role_lowered".to_owned()),
        )]
    );
    env.finish().await;
}

#[tokio::test]
async fn b17_moving_the_expiry_earlier_writes_one_revoked_row_with_reason_expiry_shortened() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let thirty = instant(env.pool(), "30 days").await;
    let made = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(thirty),
        },
    )
    .await
    .unwrap();

    let ten = instant(env.pool(), "10 days").await;
    env.ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: None,
                expires_at: Some(Some(ten)),
            },
        )
        .await
        .unwrap();

    let rows = revoked_rows(env.pool(), made.link.id).await;
    assert_eq!(rows.len(), 1, "one event for the shortened expiry");
    assert_eq!(rows[0].2.as_deref(), Some("expiry_shortened"));
    env.finish().await;
}

#[tokio::test]
async fn b17_raising_the_role_or_moving_the_expiry_later_writes_no_event() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let ten = instant(env.pool(), "10 days").await;
    let made = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(ten),
        },
    )
    .await
    .unwrap();

    let sixty = instant(env.pool(), "60 days").await;
    let changed = env
        .ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: Some(AssetRole::Editor),
                expires_at: Some(Some(sixty)),
            },
        )
        .await
        .unwrap();
    assert_eq!(changed.role, AssetRole::Editor);
    assert!(revoked_rows(env.pool(), made.link.id).await.is_empty());
    env.finish().await;
}

#[tokio::test]
async fn b17_revoke_writes_one_event_with_reason_revoked_and_a_second_revoke_writes_none() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;

    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .unwrap();
    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .expect("a second revoke is idempotent");

    let rows = revoked_rows(env.pool(), made.link.id).await;
    assert_eq!(rows.len(), 1, "revoke is idempotent with one event");
    assert_eq!(rows[0].0, "aggregate");
    assert_eq!(rows[0].1, "workspace_share_link");
    assert_eq!(rows[0].2.as_deref(), Some("revoked"));
    env.finish().await;
}

// Behaviour 18: open.

#[tokio::test]
async fn b18_open_answers_the_asset_and_the_link_with_the_higher_of_own_and_link_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (ben, _) = named(&env, OrgRole::Member, "ben").await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    grant(&env, &owner, asset.id, &mira_email, AssetRole::Editor).await;
    let made = link(&env, &owner, asset.id, AssetRole::Commenter).await;

    // ben has no grant: the link raises him to commenter, and his can* flags stay his own.
    let opened = open(&env, &ben, &made.token).await.unwrap();
    assert_eq!(opened.asset.id, asset.id);
    assert_eq!(opened.asset.access.role.as_str(), "commenter");
    assert!(
        !opened.asset.access.can_rename,
        "a link never grants rename"
    );
    assert!(!opened.asset.access.can_share, "a link never grants share");
    assert_eq!(opened.link.link_id, made.link.id);
    assert_eq!(opened.link.asset_id, asset.id);
    assert_eq!(opened.link.role, AssetRole::Commenter);
    assert!(opened.link.expires_at.is_none());

    // mira is an editor by grant: her own role is higher than the link's.
    let opened = open(&env, &mira, &made.token).await.unwrap();
    assert_eq!(opened.asset.access.role.as_str(), "editor");
    assert!(opened.asset.access.can_rename, "her own grant keeps rename");
    env.finish().await;
}

#[tokio::test]
async fn b18_a_guest_opens_only_a_members_and_guests_link() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let guest = env.person(OrgRole::Guest).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let members_only = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let with_guests = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::MembersAndGuests,
            expires_at: None,
        },
    )
    .await
    .unwrap();

    let err = open(&env, &guest, &members_only.token)
        .await
        .expect_err("a guest does not open a members link");
    assert!(matches!(err, WorkspaceError::NotFound));

    let opened = open(&env, &guest, &with_guests.token).await.unwrap();
    assert_eq!(opened.link.link_id, with_guests.link.id);
    env.finish().await;
}

#[tokio::test]
async fn b18_a_link_raises_the_role_and_never_a_can_flag() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Editor).await;

    // ben has no grant of his own: the editor link raises his role and nothing else.
    let opened = open(&env, &ben, &made.token).await.unwrap();
    let access = &opened.asset.access;
    assert_eq!(access.role.as_str(), "editor");
    assert!(!access.can_rename, "a link never grants rename");
    assert!(!access.can_move, "a link never grants move");
    assert!(!access.can_share, "a link never grants share");
    assert!(!access.can_duplicate, "a link never grants duplicate");
    env.finish().await;
}

// Behaviour 19: the refusals.

#[tokio::test]
async fn b19_an_unknown_token_or_another_orgs_member_gets_not_found() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let (other_org, outsider) = other_org_member(&env).await;

    open(&env, &ben, &made.token)
        .await
        .expect("a member of the org opens the link");

    let err = open(&env, &ben, &new_token())
        .await
        .expect_err("an unknown token is not found");
    assert!(matches!(err, WorkspaceError::NotFound));

    let err = env
        .ws
        .open_share_link(&caller_in(other_org, &outsider), &made.token)
        .await
        .expect_err("a member of another org gets the same answer as an unknown token");
    assert!(matches!(err, WorkspaceError::NotFound));
    env.finish().await;
}

#[tokio::test]
async fn b19_a_trashed_or_gone_asset_gives_not_found() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let trashed = doc(&env, &owner, "Old draft", None).await;
    let trashed_link = link(&env, &owner, trashed.id, AssetRole::Viewer).await;
    trash(env.pool(), trashed.id).await;
    let err = open(&env, &ben, &trashed_link.token)
        .await
        .expect_err("a trashed asset is not found");
    assert!(matches!(err, WorkspaceError::NotFound));

    let gone = doc(&env, &owner, "Deleted draft", None).await;
    let gone_link = link(&env, &owner, gone.id, AssetRole::Viewer).await;
    sqlx::query("DELETE FROM workspace_assets WHERE id = $1")
        .bind(gone.id)
        .execute(env.pool())
        .await
        .unwrap();
    let err = open(&env, &ben, &gone_link.token)
        .await
        .expect_err("a gone asset is not found");
    assert!(matches!(err, WorkspaceError::NotFound));
    env.finish().await;
}

#[tokio::test]
async fn b19_a_revoked_link_gives_share_link_revoked() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    open(&env, &ben, &made.token).await.unwrap();

    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .unwrap();
    let err = open(&env, &ben, &made.token)
        .await
        .expect_err("a revoked link is refused");
    assert!(matches!(err, WorkspaceError::ShareLinkRevoked));
    assert_eq!(ApiError::from(err).code(), ErrorCode::ShareLinkRevoked);
    env.finish().await;
}

#[tokio::test]
async fn b19_a_creator_who_no_longer_qualifies_gives_share_link_revoked() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(&env, &owner, private).await;
    let deal = doc(&env, &owner, "Deal memo", Some(room.id)).await;
    let made = link(&env, &mira, deal.id, AssetRole::Viewer).await;
    open(&env, &ben, &made.token)
        .await
        .expect("the link opens while mira may share");

    env.ws
        .remove_space_member(&env.caller(&owner), room.id, mira.id)
        .await
        .unwrap();
    let err = open(&env, &ben, &made.token)
        .await
        .expect_err("the creator no longer may share");
    assert!(matches!(err, WorkspaceError::ShareLinkRevoked));
    env.finish().await;
}

#[tokio::test]
async fn b19_an_expiry_equal_to_now_or_before_now_gives_share_link_expired() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;

    let at_now = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        at_now.link.id,
        "UPDATE workspace_share_links SET expires_at = now() WHERE id = $1",
    )
    .await;
    let err = open(&env, &ben, &at_now.token)
        .await
        .expect_err("the instant itself is expired");
    assert!(matches!(err, WorkspaceError::ShareLinkExpired));
    assert_eq!(ApiError::from(err).code(), ErrorCode::ShareLinkExpired);

    let before = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        before.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    let err = open(&env, &ben, &before.token)
        .await
        .expect_err("an expiry in the past is expired");
    assert!(matches!(err, WorkspaceError::ShareLinkExpired));
    env.finish().await;
}

// Behaviour 20: the use rows.

#[tokio::test]
async fn b20_an_open_writes_one_use_row_and_a_second_open_moves_last_used_at() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;

    open(&env, &ben, &made.token).await.unwrap();
    assert_eq!(use_rows(env.pool(), made.link.id).await, 1);
    let (first, last) = use_times(env.pool(), made.link.id, ben.id).await;

    tokio::time::sleep(Duration::from_millis(20)).await;
    open(&env, &ben, &made.token).await.unwrap();
    assert_eq!(use_rows(env.pool(), made.link.id).await, 1, "still one row");
    let (first_again, last_again) = use_times(env.pool(), made.link.id, ben.id).await;
    assert_eq!(first_again, first, "the first use stays");
    assert_ne!(last_again, last, "the second open moves last_used_at");
    env.finish().await;
}

// Behaviour 21: the open by id, and the race.

#[tokio::test]
async fn b21_link_access_by_id_needs_a_use_row_and_succeeds_with_one() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let caller = env.caller(&ben);
    let hooks = WorkspaceHooks::default();

    let mut tx = env.pool().begin().await.unwrap();
    let ctx = WorkspaceContext::new(&caller, env.perm.as_ref(), &hooks);
    let err = link_access_by_id(&mut tx, &ctx, made.link.id)
        .await
        .expect_err("no use row for this caller yet");
    assert!(matches!(err, WorkspaceError::NotFound));
    drop(tx);

    open(&env, &ben, &made.token).await.unwrap();

    let mut tx = env.pool().begin().await.unwrap();
    let ctx = WorkspaceContext::new(&caller, env.perm.as_ref(), &hooks);
    let access = link_access_by_id(&mut tx, &ctx, made.link.id)
        .await
        .unwrap();
    assert_eq!(access.link_id, made.link.id);
    assert_eq!(access.role, AssetRole::Viewer);
    // Pool::close waits for every checked-out connection, so release it first.
    drop(tx);
    env.finish().await;
}

#[tokio::test]
async fn b21_after_a_revoke_link_access_by_id_fails() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    open(&env, &ben, &made.token).await.unwrap();
    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .unwrap();

    let caller = env.caller(&ben);
    let hooks = WorkspaceHooks::default();
    let mut tx = env.pool().begin().await.unwrap();
    let ctx = WorkspaceContext::new(&caller, env.perm.as_ref(), &hooks);
    let err = link_access_by_id(&mut tx, &ctx, made.link.id)
        .await
        .expect_err("a revoked link is refused by id too");
    assert!(matches!(err, WorkspaceError::ShareLinkRevoked));
    // Pool::close waits for every checked-out connection, so release it first.
    drop(tx);
    env.finish().await;
}

/// The revoke race. Run it 20 times under load: `cargo test ... share_links::race --
/// --test-threads=1` in a shell loop, and every run must pass.
mod race {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn b21_once_a_revoke_commits_no_link_access_that_starts_later_succeeds() {
        let env = Env::new().await;
        let owner = env.person(OrgRole::Owner).await;
        let ben = env.person(OrgRole::Member).await;
        let asset = doc(&env, &owner, "Q3 plan", None).await;
        let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
        open(&env, &ben, &made.token).await.unwrap();
        let ben_caller = env.caller(&ben);

        let revoked = Arc::new(AtomicBool::new(false));
        let mut readers = Vec::new();
        for _ in 0..4 {
            let pool = env.pool().clone();
            let perm = env.perm.clone();
            let caller = ben_caller.clone();
            let token = made.token.clone();
            let revoked = revoked.clone();
            readers.push(tokio::spawn(async move {
                let hooks = WorkspaceHooks::default();
                let ctx = WorkspaceContext::new(&caller, perm.as_ref(), &hooks);
                let mut successes_after_revoke = 0_u32;
                for _ in 0..200 {
                    // Read the flag before the transaction starts: a read that starts after the
                    // revoke committed must not succeed.
                    let after_revoke = revoked.load(Ordering::SeqCst);
                    let mut tx = pool.begin().await.unwrap();
                    let result = link_access(&mut tx, &ctx, &token).await;
                    drop(tx);
                    if after_revoke && result.is_ok() {
                        successes_after_revoke += 1;
                    }
                }
                successes_after_revoke
            }));
        }

        tokio::time::sleep(Duration::from_millis(100)).await;
        env.ws
            .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
            .await
            .unwrap();
        revoked.store(true, Ordering::SeqCst);

        for reader in readers {
            assert_eq!(
                reader.await.unwrap(),
                0,
                "no link_access that started after the revoke committed succeeded"
            );
        }
        let err = open(&env, &ben, &made.token)
            .await
            .expect_err("the service refuses the link after the revoke");
        assert!(matches!(err, WorkspaceError::ShareLinkRevoked));
        env.finish().await;
    }
}

// Behaviour 22: the revoke reaches the users who opened the link.

#[tokio::test]
async fn b22_a_revoke_reaches_exactly_the_users_with_a_use_row() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let quiet = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    open(&env, &ben, &made.token).await.unwrap();
    open(&env, &mira, &made.token).await.unwrap();

    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .unwrap();

    let (event_id, org_id, payload): (Uuid, Option<Uuid>, serde_json::Value) = sqlx::query_as(
        "SELECT id, org_id, payload FROM outbox_events \
         WHERE event_type = 'share_link.revoked' AND aggregate_id = $1",
    )
    .bind(made.link.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    let row = ClaimedOutboxRow {
        id: event_id,
        org_id,
        event_type: "share_link.revoked".to_owned(),
        aggregate_type: "workspace_share_link".to_owned(),
        aggregate_id: made.link.id,
        delivery_mode: DeliveryMode::Aggregate,
        target: None,
        payload,
        attempts: 0,
        created_at_ms: 0,
        thread_seq: None,
        quoted_thread_seq: None,
    };

    let mut conn = env.pool().acquire().await.unwrap();
    let deliveries = ShareLinkOutboxHandler
        .deliveries(&mut conn, &row)
        .await
        .unwrap();
    let mut users: Vec<Uuid> = deliveries.iter().map(|d| d.user_id).collect();
    users.sort();
    let mut expected = vec![ben.id, mira.id];
    expected.sort();
    assert_eq!(users, expected, "exactly the users with a use row");
    assert!(
        !users.contains(&quiet.id),
        "a member who never opened hears nothing"
    );
    assert!(deliveries.iter().all(|d| d.org_id == env.org));
    // Pool::close waits for every checked-out connection, so release it first.
    drop(conn);
    env.finish().await;
}

#[tokio::test]
async fn b22_a_late_trash_event_leaves_a_restored_file_open() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    open(&env, &ben, &made.token).await.unwrap();
    env.ws
        .trash_asset(&env.caller(&owner), asset.id)
        .await
        .unwrap();

    let (event_id, payload): (Uuid, serde_json::Value) = sqlx::query_as(
        "SELECT id, payload FROM outbox_events \
         WHERE event_type = 'share_link.revoked' AND aggregate_id = $1",
    )
    .bind(made.link.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    let row = ClaimedOutboxRow {
        id: event_id,
        org_id: Some(env.org),
        event_type: "share_link.revoked".to_owned(),
        aggregate_type: "workspace_share_link".to_owned(),
        aggregate_id: made.link.id,
        delivery_mode: DeliveryMode::Aggregate,
        target: None,
        payload,
        attempts: 0,
        created_at_ms: 0,
        thread_seq: None,
        quoted_thread_seq: None,
    };

    let mut conn = env.pool().acquire().await.unwrap();
    let in_trash = ShareLinkOutboxHandler
        .deliveries(&mut conn, &row)
        .await
        .unwrap();
    assert_eq!(in_trash.len(), 1, "in Trash, the opener's view ends");

    env.ws
        .restore_asset(&env.caller(&owner), asset.id)
        .await
        .unwrap();
    open(&env, &ben, &made.token).await.unwrap();
    let restored = ShareLinkOutboxHandler
        .deliveries(&mut conn, &row)
        .await
        .unwrap();
    assert!(
        restored.is_empty(),
        "the link works again, so the late event must not end the view"
    );
    // Pool::close waits for every checked-out connection, so release it first.
    drop(conn);
    env.finish().await;
}

#[tokio::test]
async fn b22_a_use_row_is_read_only_through_its_own_org() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    open(&env, &ben, &made.token).await.unwrap();
    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .unwrap();

    let (event_id, payload): (Uuid, serde_json::Value) = sqlx::query_as(
        "SELECT id, payload FROM outbox_events \
         WHERE event_type = 'share_link.revoked' AND aggregate_id = $1",
    )
    .bind(made.link.id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    let claim = |org_id: Uuid| ClaimedOutboxRow {
        id: event_id,
        org_id: Some(org_id),
        event_type: "share_link.revoked".to_owned(),
        aggregate_type: "workspace_share_link".to_owned(),
        aggregate_id: made.link.id,
        delivery_mode: DeliveryMode::Aggregate,
        target: None,
        payload: payload.clone(),
        attempts: 0,
        created_at_ms: 0,
        thread_seq: None,
        quoted_thread_seq: None,
    };
    let (other_org, _) = other_org_member(&env).await;

    let mut conn = env.pool().acquire().await.unwrap();
    let own = ShareLinkOutboxHandler
        .deliveries(&mut conn, &claim(env.org))
        .await
        .unwrap();
    assert_eq!(own.len(), 1, "the link's own org still reaches its opener");
    let foreign = ShareLinkOutboxHandler
        .deliveries(&mut conn, &claim(other_org))
        .await
        .unwrap();
    assert!(
        foreign.is_empty(),
        "a row claimed for another org reaches no use row of this link"
    );
    // Pool::close waits for every checked-out connection, so release it first.
    drop(conn);
    env.finish().await;
}

#[tokio::test]
async fn b20_a_use_row_cannot_name_a_link_of_another_org() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let (other_org, outsider) = other_org_member(&env).await;

    let err = sqlx::query(
        "INSERT INTO workspace_share_link_uses (org_id, link_id, user_id) VALUES ($1, $2, $3)",
    )
    .bind(other_org)
    .bind(made.link.id)
    .bind(outsider.id)
    .execute(env.pool())
    .await
    .expect_err("a use row must name its link's own org");
    let db_err = err.as_database_error().expect("a database error");
    assert_eq!(db_err.code().as_deref(), Some("23503"), "{db_err}");
    env.finish().await;
}

// Behaviour 23: audit, and the token outside every row that is not the link row.

#[tokio::test]
async fn b23_each_create_change_and_revoke_appends_one_audit_row_naming_the_link() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Editor).await;
    let id = made.link.id;
    assert_eq!(
        audit_rows(env.pool(), "workspace.share_link_created", id).await,
        1
    );

    env.ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            id,
            UpdateShareLink {
                role: Some(AssetRole::Viewer),
                expires_at: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        audit_rows(env.pool(), "workspace.share_link_changed", id).await,
        1
    );

    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, id)
        .await
        .unwrap();
    assert_eq!(
        audit_rows(env.pool(), "workspace.share_link_revoked", id).await,
        1
    );
    env.finish().await;
}

#[tokio::test]
async fn b23_the_token_never_appears_in_audit_rows_or_outbox_payloads() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Editor).await;
    open(&env, &ben, &made.token).await.unwrap();
    env.ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: Some(AssetRole::Viewer),
                expires_at: None,
            },
        )
        .await
        .unwrap();
    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .unwrap();

    let in_audit: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE strpos(metadata::text, $1) > 0")
            .bind(&made.token)
            .fetch_one(env.pool())
            .await
            .unwrap();
    assert_eq!(in_audit, 0, "the token is in no audit row");

    let in_outbox: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE strpos(payload::text, $1) > 0",
    )
    .bind(&made.token)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(in_outbox, 0, "the token is in no outbox payload");
    env.finish().await;
}

// Behaviour 35: `expiresAt: null` takes the end date off a link. Absent leaves it, a date sets it.
// Taking it off an expired link brings the link back, so every check of creating or reviving one
// runs again, in the same transaction and under the same locks.

/// The change that takes the end date off: `expiresAt` present and null, role absent.
fn clear_expiry() -> UpdateShareLink {
    UpdateShareLink {
        role: None,
        expires_at: Some(None),
    }
}

/// The stored `expires_at` of `link`, as the database writes it (null when there is none).
async fn stored_expiry(pool: &PgPool, link: Uuid) -> Option<String> {
    sqlx::query_scalar(
        "SELECT to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM workspace_share_links WHERE id = $1",
    )
    .bind(link)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The `expiresAtFrom`/`expiresAtTo` of the one `workspace.share_link_changed` audit row of `link`.
async fn audit_expiry_pair(pool: &PgPool, link: Uuid) -> (Option<String>, Option<String>) {
    sqlx::query_as(
        "SELECT metadata->>'expiresAtFrom', metadata->>'expiresAtTo' FROM audit_logs \
         WHERE action = 'workspace.share_link_changed' AND metadata->>'shareLinkId' = $1 \
         ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(link.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn b35_taking_the_end_date_off_a_live_link_removes_it_and_writes_no_event() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let thirty = instant(env.pool(), "30 days").await;
    let made = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(thirty.clone()),
        },
    )
    .await
    .unwrap();
    let before = stored_expiry(env.pool(), made.link.id).await;

    let changed = env
        .ws
        .update_share_link(&env.caller(&owner), asset.id, made.link.id, clear_expiry())
        .await
        .unwrap();
    assert_eq!(changed.expires_at, None, "the end date is off");
    assert_eq!(changed.status, ShareLinkStatus::Live);
    assert_eq!(stored_expiry(env.pool(), made.link.id).await, None);
    assert!(
        revoked_rows(env.pool(), made.link.id).await.is_empty(),
        "taking a date off lengthens the link: no event, as with moving it later"
    );
    assert_eq!(
        audit_expiry_pair(env.pool(), made.link.id).await,
        (before.clone(), None),
        "the audit row names the field with its old and new value"
    );
    assert!(before.is_some());
    env.finish().await;
}

#[tokio::test]
async fn b35_absent_expires_at_leaves_the_date_and_a_date_still_sets_it() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let thirty = instant(env.pool(), "30 days").await;
    let made = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(thirty),
        },
    )
    .await
    .unwrap();
    let before = stored_expiry(env.pool(), made.link.id).await;

    let changed = env
        .ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: Some(AssetRole::Commenter),
                expires_at: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(changed.expires_at, before, "absent leaves the date");
    assert_eq!(
        audit_expiry_pair(env.pool(), made.link.id).await,
        (before.clone(), before.clone()),
        "the audit row still names the field: old and new are the same"
    );

    let sixty = instant(env.pool(), "60 days").await;
    let changed = env
        .ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            made.link.id,
            UpdateShareLink {
                role: None,
                expires_at: Some(Some(sixty)),
            },
        )
        .await
        .unwrap();
    assert!(changed.expires_at.is_some(), "a date still sets it");
    assert!(revoked_rows(env.pool(), made.link.id).await.is_empty());
    env.finish().await;
}

#[tokio::test]
async fn b35_taking_the_end_date_off_an_expired_link_brings_it_back() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    let err = open(&env, &ben, &made.token)
        .await
        .expect_err("an expired link does not open");
    assert!(matches!(err, WorkspaceError::ShareLinkExpired));

    let changed = env
        .ws
        .update_share_link(&env.caller(&owner), asset.id, made.link.id, clear_expiry())
        .await
        .unwrap();
    assert_eq!(changed.expires_at, None);
    assert_eq!(changed.status, ShareLinkStatus::Live, "the link is back");
    open(&env, &ben, &made.token)
        .await
        .expect("the same address opens again once the date is off");
    env.finish().await;
}

#[tokio::test]
async fn b35_taking_the_end_date_off_a_revoked_link_is_a_conflict_and_it_stays_revoked() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let ben = env.person(OrgRole::Member).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let thirty = instant(env.pool(), "30 days").await;
    let made = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(thirty),
        },
    )
    .await
    .unwrap();
    let before = stored_expiry(env.pool(), made.link.id).await;
    env.ws
        .revoke_share_link(&env.caller(&owner), asset.id, made.link.id)
        .await
        .unwrap();

    let err = env
        .ws
        .update_share_link(&env.caller(&owner), asset.id, made.link.id, clear_expiry())
        .await
        .expect_err("a revoked link is no longer a link anyone may change");
    assert!(matches!(err, WorkspaceError::Conflict(_)), "{err:?}");
    assert_eq!(stored_expiry(env.pool(), made.link.id).await, before);
    let err = open(&env, &ben, &made.token)
        .await
        .expect_err("a revoked link stays revoked");
    assert!(matches!(err, WorkspaceError::ShareLinkRevoked));
    env.finish().await;
}

#[tokio::test]
async fn b35_clearing_by_a_caller_who_cannot_share_is_denied_and_the_date_stays() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (viewer, viewer_email) = named(&env, OrgRole::Member, "viewer").await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    grant(&env, &owner, asset.id, &viewer_email, AssetRole::Viewer).await;
    // One live link and one expired: neither may be brought back by a viewer.
    let live_made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        live_made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() + interval '30 days' WHERE id = $1",
    )
    .await;
    let expired_made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        expired_made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;

    for made in [&live_made, &expired_made] {
        let before = stored_expiry(env.pool(), made.link.id).await;
        let err = env
            .ws
            .update_share_link(&env.caller(&viewer), asset.id, made.link.id, clear_expiry())
            .await
            .expect_err("a viewer cannot take the end date off a link");
        assert!(matches!(err, WorkspaceError::PermissionDenied), "{err:?}");
        assert_eq!(
            stored_expiry(env.pool(), made.link.id).await,
            before,
            "the refused change leaves the stored date alone"
        );
    }
    env.finish().await;
}

#[tokio::test]
async fn b35_a_guest_and_a_former_space_member_cannot_take_the_end_date_off() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let guest = env.person(OrgRole::Guest).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(&env, &owner, private).await;
    let deal = doc(&env, &owner, "Deal memo", Some(room.id)).await;
    let made = link(&env, &mira, deal.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    let before = stored_expiry(env.pool(), made.link.id).await;

    let err = env
        .ws
        .update_share_link(&env.caller(&guest), deal.id, made.link.id, clear_expiry())
        .await
        .expect_err("a guest takes no end date off");
    assert!(matches!(err, WorkspaceError::PermissionDenied), "{err:?}");

    env.ws
        .remove_space_member(&env.caller(&owner), room.id, mira.id)
        .await
        .unwrap();
    let err = env
        .ws
        .update_share_link(&env.caller(&mira), deal.id, made.link.id, clear_expiry())
        .await
        .expect_err("a former member brings no expired link back");
    assert!(
        matches!(
            err,
            WorkspaceError::NotFound | WorkspaceError::PermissionDenied
        ),
        "{err:?}"
    );
    assert_eq!(stored_expiry(env.pool(), made.link.id).await, before);
    env.finish().await;
}

#[tokio::test]
async fn b35_a_space_editor_may_take_the_end_date_off_an_expired_link_at_their_role() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut edit = new_space("Shared drafts", SpaceVisibility::Company);
    edit.default_access = Some(DefaultAccess::Edit);
    let edit_space = create_space(&env, &owner, edit).await;
    let in_edit = doc(&env, &owner, "Edit draft", Some(edit_space.id)).await;
    let made = link(&env, &owner, in_edit.id, AssetRole::Editor).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;

    let changed = env
        .ws
        .update_share_link(&env.caller(&mira), in_edit.id, made.link.id, clear_expiry())
        .await
        .unwrap();
    assert_eq!(changed.status, ShareLinkStatus::Live);
    env.finish().await;
}

#[tokio::test]
async fn b35_a_manager_demoted_to_member_cannot_bring_an_expired_link_back() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(&env, &owner, private).await;
    let deal = doc(&env, &owner, "Deal memo", Some(room.id)).await;
    // Mira manages the Space, so she may share and her editor link is live. Demoted to a plain
    // member she may view but no longer share, so she cannot revive even her own link.
    let made = link(&env, &mira, deal.id, AssetRole::Editor).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    env.ws
        .set_space_member(
            &env.caller(&owner),
            room.id,
            mira.id,
            SpaceMemberRole::Member,
        )
        .await
        .unwrap();
    let before = stored_expiry(env.pool(), made.link.id).await;

    let err = env
        .ws
        .update_share_link(&env.caller(&mira), deal.id, made.link.id, clear_expiry())
        .await
        .expect_err("a demoted manager brings no expired link back");
    assert!(matches!(err, WorkspaceError::PermissionDenied), "{err:?}");
    assert_eq!(stored_expiry(env.pool(), made.link.id).await, before);
    env.finish().await;
}

#[tokio::test]
async fn b35_clearing_an_expired_link_counts_against_the_live_cap() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    // Twenty live links fill the cap; expire one in the database, then a new link takes its
    // slot, leaving the expired one outside it.
    let hour = instant(env.pool(), "1 hour").await;
    for _ in 0..19 {
        link(&env, &owner, asset.id, AssetRole::Viewer).await;
    }
    let expired = create(
        &env,
        &owner,
        asset.id,
        CreateShareLink {
            role: AssetRole::Viewer,
            audience: LinkAudience::Members,
            expires_at: Some(hour),
        },
    )
    .await
    .unwrap();
    set_link(
        env.pool(),
        expired.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    link(&env, &owner, asset.id, AssetRole::Viewer).await;
    let before = stored_expiry(env.pool(), expired.link.id).await;

    let err = env
        .ws
        .update_share_link(
            &env.caller(&owner),
            asset.id,
            expired.link.id,
            clear_expiry(),
        )
        .await
        .expect_err("the 21st live link is a conflict, also by taking the date off");
    assert!(matches!(err, WorkspaceError::Conflict(_)), "{err:?}");
    assert_eq!(
        stored_expiry(env.pool(), expired.link.id).await,
        before,
        "the link stays expired"
    );
    env.finish().await;
}

#[tokio::test]
async fn b35_clearing_on_a_trashed_asset_is_asset_trashed() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let asset = doc(&env, &owner, "Q3 plan", None).await;
    let made = link(&env, &owner, asset.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() + interval '30 days' WHERE id = $1",
    )
    .await;
    trash(env.pool(), asset.id).await;

    let err = env
        .ws
        .update_share_link(&env.caller(&owner), asset.id, made.link.id, clear_expiry())
        .await
        .expect_err("a trashed asset takes no change");
    assert!(matches!(err, WorkspaceError::AssetTrashed), "{err:?}");
    env.finish().await;
}

/// The race: the caller loses share access while her change waits for the asset lock. The checks
/// run inside the transaction, after the lock, so the change is refused and no open link is left.
#[tokio::test]
async fn b35_race_losing_share_access_while_clearing_leaves_the_link_expired() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(&env, &owner, private).await;
    let deal = doc(&env, &owner, "Deal memo", Some(room.id)).await;
    let made = link(&env, &mira, deal.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    let before = stored_expiry(env.pool(), made.link.id).await;

    // Hold the asset row, as a writer that started first would.
    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE")
        .bind(deal.id)
        .execute(&mut *hold)
        .await
        .unwrap();

    let ws = env.ws.clone();
    let caller = env.caller(&mira);
    let asset_id = deal.id;
    let link_id = made.link.id;
    let pending = tokio::spawn(async move {
        ws.update_share_link(&caller, asset_id, link_id, clear_expiry())
            .await
    });
    tokio::time::sleep(Duration::from_millis(300)).await;

    // While the change waits, mira loses the Space, and with it the right to share.
    env.ws
        .remove_space_member(&env.caller(&owner), room.id, mira.id)
        .await
        .unwrap();
    drop(hold);

    let err = pending
        .await
        .unwrap()
        .expect_err("the change re-checks access after the lock and refuses");
    assert!(
        matches!(
            err,
            WorkspaceError::PermissionDenied | WorkspaceError::NotFound
        ),
        "{err:?}"
    );
    assert_eq!(
        stored_expiry(env.pool(), made.link.id).await,
        before,
        "no open link is left behind"
    );
    let ben = env.person(OrgRole::Member).await;
    let err = open(&env, &ben, &made.token)
        .await
        .expect_err("the link is still expired");
    assert!(matches!(err, WorkspaceError::ShareLinkExpired));
    env.finish().await;
}
