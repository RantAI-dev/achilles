//! Taking the end date off a share link (W4-35), split out of `share_links.rs` when it passed
//! the size limit: `expiresAt: null` removes the date, absent leaves it, and a revival of an
//! expired link runs the create checks in the same transaction, including the races against a
//! Space removal and a deleted direct grant.

use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::{AssetRole, CreateGrant, GrantTarget};
use achilles_workspace::share_links::{
    CreateShareLink, LinkAudience, ShareLinkStatus, UpdateShareLink,
};
use achilles_workspace::spaces::{DefaultAccess, SpaceMemberRole, SpaceVisibility};
use sqlx::PgPool;
use uuid::Uuid;

use super::share_links::{
    create, doc, grant, instant, link, named, open, revoked_rows, set_link, trash,
};
use super::support::{Env, Person, create_space, new_space};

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

/// The same race from the other lock: the PATCH waits on the link row, and the manager is
/// removed from the Space in that window. Nothing may be read before the link lock, or the
/// removal would land between the access check and the write and the expired link would open.
#[tokio::test]
async fn b35_race_space_removal_while_waiting_on_the_link_row_leaves_the_link_expired() {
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

    // Hold the link row, as a writer of this link that started first would.
    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_share_links WHERE id = $1 FOR UPDATE")
        .bind(made.link.id)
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

    // While the change waits for the link row, mira loses the Space.
    env.ws
        .remove_space_member(&env.caller(&owner), room.id, mira.id)
        .await
        .unwrap();
    drop(hold);

    let err = pending
        .await
        .unwrap()
        .expect_err("the change reads access only after every lock, so the removal is seen");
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
    env.finish().await;
}

/// A deleted direct grant serializes on the asset row with the PATCH: while the PATCH holds or
/// waits for the asset, the deletion waits behind it, so the PATCH either runs first with the
/// access it read, or sees the grant gone. It never runs on access read before a deletion that
/// already committed. (Direct grants never give `canShare` on their own; mira manages the Space,
/// so the PATCH succeeds and the deletion lands after it.)
#[tokio::test]
async fn b35_race_deleting_the_callers_direct_grant_waits_for_the_patch() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, mira_email) = named(&env, OrgRole::Member, "mira").await;
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(&env, &owner, private).await;
    let deal = doc(&env, &owner, "Deal memo", Some(room.id)).await;
    let written = env
        .ws
        .create_grant(
            &env.caller(&owner),
            deal.id,
            CreateGrant {
                target: GrantTarget::Email(mira_email),
                role: AssetRole::Editor,
                notify: false,
            },
        )
        .await
        .unwrap();
    let made = link(&env, &mira, deal.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;

    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_share_links WHERE id = $1 FOR UPDATE")
        .bind(made.link.id)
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

    let ws2 = env.ws.clone();
    let owner_caller = env.caller(&owner);
    let grant_id = written.grant.id;
    let deleting =
        tokio::spawn(async move { ws2.delete_grant(&owner_caller, asset_id, grant_id).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !deleting.is_finished(),
        "the deletion waits behind the PATCH instead of landing between its check and its write"
    );

    drop(hold);
    pending
        .await
        .unwrap()
        .expect("the PATCH runs first, with the access it read under the locks");
    deleting.await.unwrap().unwrap();
    let grants_left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_asset_grants WHERE id = $1")
            .bind(grant_id)
            .fetch_one(env.pool())
            .await
            .unwrap();
    assert_eq!(grants_left, 0, "the deletion lands after the PATCH");
    env.finish().await;
}
