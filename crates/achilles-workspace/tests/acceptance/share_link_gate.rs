//! The share-link gate under contention (third review of W4-35): the gate takes the team lock
//! before the Space lock, as team deletion does, so the two never deadlock; access is decided on
//! the caller's membership row as locked, not on the session's stale copy; and an open by link id
//! from a caller with no use row never waits on the link lock.

use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_contacts::teams::TeamService;
use achilles_core::team_events::{TeamEventsError, TeamEventsRemoval};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::AssetRole;
use achilles_workspace::share_links::{CreateShareLink, LinkAudience, UpdateShareLink};
use achilles_workspace::spaces::SpaceVisibility;
use sqlx::PgConnection;
use uuid::Uuid;

use super::share_links::{doc, link, named, open, set_link};
use super::support::{Env, Person, create_space, create_team, new_space};

/// No calendar events exist in these fixtures, so the events port of a team deletion locks and
/// removes nothing; the team and Space locks of the real deletion still run.
struct NoEvents;

impl TeamEventsRemoval<PgConnection> for NoEvents {
    fn lock_team_events<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
    ) -> achilles_core::team_space::BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async { Ok(()) })
    }

    fn remove_team_events<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _team_id: Uuid,
    ) -> achilles_core::team_space::BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async { Ok(()) })
    }
}

/// The change that takes the end date off: `expiresAt` present and null, role absent.
fn clear_expiry() -> UpdateShareLink {
    UpdateShareLink {
        role: None,
        expires_at: Some(None),
    }
}

/// How many deadlocks this test's database has seen: the gate must add none.
async fn deadlocks(env: &Env) -> i64 {
    sqlx::query_scalar("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
        .fetch_one(env.pool())
        .await
        .unwrap()
}

/// One team with its default Space, a document of the org owner in it, and the team row held by
/// nobody yet. Returns (team id, space id, asset id).
async fn team_doc_fixture(env: &Env, owner: &Person, lead: &Person) -> (Uuid, Uuid, Uuid) {
    let team = create_team(env, owner, lead, &[], true).await;
    let space_id = team
        .default_space_id
        .expect("the team has its default Space");
    let asset = doc(env, owner, "Team memo", Some(space_id)).await;
    (team.id, space_id, asset.id)
}

/// Holds the team row on one connection, then runs the team deletion and `during` against each
/// other: the deletion queues on the team row first, `during` queues behind it, and releasing
/// the hold lets the two race for real. Both must finish; the deletion's own retry loop must not
/// be what saves the round, so the database deadlock count is asserted too.
async fn team_delete_race(
    env: &Env,
    owner: Person,
    team_id: Uuid,
    during: impl Future<Output = Result<(), WorkspaceError>> + Send + 'static,
) {
    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM teams WHERE org_id = $1 AND id = $2 FOR UPDATE")
        .bind(env.org)
        .bind(team_id)
        .execute(&mut *hold)
        .await
        .unwrap();

    let service: TeamService = env.team_service();
    let caller = env.contacts_caller(&owner);
    let deleting = tokio::spawn(async move { service.delete(&caller, team_id, &NoEvents).await });
    tokio::time::sleep(Duration::from_millis(250)).await;

    let during = tokio::spawn(during);
    tokio::time::sleep(Duration::from_millis(250)).await;
    drop(hold);

    let deleted = tokio::time::timeout(Duration::from_secs(20), deleting)
        .await
        .expect("the team deletion finishes")
        .unwrap();
    assert!(deleted.is_ok(), "the team deletion succeeds: {deleted:?}");
    let raced = tokio::time::timeout(Duration::from_secs(20), during)
        .await
        .expect("the racing share-link call finishes")
        .unwrap();
    assert!(
        !matches!(raced, Err(WorkspaceError::Database(_))),
        "the share-link call must not fail on a database error: {raced:?}"
    );
    raced.expect("the share-link call succeeds");
}

/// Team deletion locks the team, then its Spaces; the gate must take them in that order, so a
/// deletion racing a link change (or create) never deadlocks: 20 rounds, no 40P01.
#[tokio::test]
async fn gate_team_delete_against_link_patch_never_deadlocks() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let before = deadlocks(&env).await;
    for _round in 0..20 {
        let (team_id, _space, asset_id) = team_doc_fixture(&env, &owner, &lead).await;
        let made = link(&env, &owner, asset_id, AssetRole::Viewer).await;
        set_link(
            env.pool(),
            made.link.id,
            "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
        )
        .await;
        let ws = env.ws.clone();
        let caller = env.caller(&owner);
        team_delete_race(&env, owner, team_id, async move {
            ws.update_share_link(&caller, asset_id, made.link.id, clear_expiry())
                .await
                .map(|_| ())
        })
        .await;
    }
    assert_eq!(deadlocks(&env).await, before, "no deadlock in 20 rounds");
    env.finish().await;
}

/// The same race against a link create, which takes the same gate with no link row of its own.
#[tokio::test]
async fn gate_team_delete_against_link_create_never_deadlocks() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let lead = env.person(OrgRole::Member).await;
    let before = deadlocks(&env).await;
    for _round in 0..20 {
        let (team_id, _space, asset_id) = team_doc_fixture(&env, &owner, &lead).await;
        let ws = env.ws.clone();
        let caller = env.caller(&owner);
        team_delete_race(&env, owner, team_id, async move {
            ws.create_share_link(
                &caller,
                asset_id,
                CreateShareLink {
                    role: AssetRole::Viewer,
                    audience: LinkAudience::Members,
                    expires_at: None,
                },
            )
            .await
            .map(|_| ())
        })
        .await;
    }
    assert_eq!(deadlocks(&env).await, before, "no deadlock in 20 rounds");
    env.finish().await;
}

/// A private Space mira manages, her document-link on it, expired: the fixture the waiting
/// races below start from. Returns (asset id, link id).
async fn manager_link_fixture(env: &Env, owner: &Person, mira: &Person) -> (Uuid, Uuid) {
    let mut private = new_space("Deal room", SpaceVisibility::Private);
    private.manager_ids = vec![mira.id];
    let room = create_space(env, owner, private).await;
    let deal = doc(env, owner, "Deal memo", Some(room.id)).await;
    let made = link(env, mira, deal.id, AssetRole::Viewer).await;
    set_link(
        env.pool(),
        made.link.id,
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .await;
    (deal.id, made.link.id)
}

/// The stored `expires_at` of `link_id`, as the database writes it (null when there is none).
async fn stored_expiry(env: &Env, link_id: Uuid) -> Option<String> {
    sqlx::query_scalar(
        "SELECT to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM workspace_share_links WHERE id = $1",
    )
    .bind(link_id)
    .fetch_one(env.pool())
    .await
    .unwrap()
}

/// Deactivates `user` in the org in SQL, as the admin service's row write does.
async fn deactivate(env: &Env, user: Uuid) {
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(env.org)
        .bind(user)
        .execute(env.pool())
        .await
        .unwrap();
}

/// While mira's clearing PATCH waits on the link row, she is deactivated. The session still
/// says member; the gate's locked row says deactivated, and the change is refused.
#[tokio::test]
async fn gate_deactivation_while_patch_waits_on_the_link_row_refuses() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let (asset_id, link_id) = manager_link_fixture(&env, &owner, &mira).await;
    let before = stored_expiry(&env, link_id).await;

    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_share_links WHERE id = $1 FOR UPDATE")
        .bind(link_id)
        .execute(&mut *hold)
        .await
        .unwrap();
    let ws = env.ws.clone();
    let caller = env.caller(&mira);
    let pending = tokio::spawn(async move {
        ws.update_share_link(&caller, asset_id, link_id, clear_expiry())
            .await
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    deactivate(&env, mira.id).await;
    drop(hold);

    let err = tokio::time::timeout(Duration::from_secs(10), pending)
        .await
        .expect("the PATCH finishes")
        .unwrap()
        .expect_err("a deactivated caller is refused after the lock");
    assert!(matches!(err, WorkspaceError::PermissionDenied), "{err:?}");
    assert_eq!(
        stored_expiry(&env, link_id).await,
        before,
        "the link stays expired"
    );
    env.finish().await;
}

/// While mira's clearing PATCH waits, her org role is lowered to guest in the database. The
/// session still says member; the check must use the locked row's guest role and refuse.
#[tokio::test]
async fn gate_demotion_to_guest_while_patch_waits_refuses() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let (asset_id, link_id) = manager_link_fixture(&env, &owner, &mira).await;
    let before = stored_expiry(&env, link_id).await;

    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_share_links WHERE id = $1 FOR UPDATE")
        .bind(link_id)
        .execute(&mut *hold)
        .await
        .unwrap();
    let ws = env.ws.clone();
    let caller = env.caller(&mira);
    let pending = tokio::spawn(async move {
        ws.update_share_link(&caller, asset_id, link_id, clear_expiry())
            .await
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(env.org)
        .bind(mira.id)
        .execute(env.pool())
        .await
        .unwrap();
    drop(hold);

    let err = tokio::time::timeout(Duration::from_secs(10), pending)
        .await
        .expect("the PATCH finishes")
        .unwrap()
        .expect_err("a caller demoted to guest is refused after the lock");
    assert!(matches!(err, WorkspaceError::PermissionDenied), "{err:?}");
    assert_eq!(
        stored_expiry(&env, link_id).await,
        before,
        "the link stays expired"
    );
    env.finish().await;
}

/// While mira's create waits on the asset row, she is deactivated: no link is created.
#[tokio::test]
async fn gate_deactivation_while_create_waits_on_the_asset_row_refuses() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let (asset_id, link_id) = manager_link_fixture(&env, &owner, &mira).await;

    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE")
        .bind(asset_id)
        .execute(&mut *hold)
        .await
        .unwrap();
    let ws = env.ws.clone();
    let caller = env.caller(&mira);
    let pending = tokio::spawn(async move {
        ws.create_share_link(
            &caller,
            asset_id,
            CreateShareLink {
                role: AssetRole::Viewer,
                audience: LinkAudience::Members,
                expires_at: None,
            },
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    deactivate(&env, mira.id).await;
    drop(hold);

    let err = tokio::time::timeout(Duration::from_secs(10), pending)
        .await
        .expect("the create finishes")
        .unwrap()
        .expect_err("a deactivated caller is refused after the lock");
    assert!(matches!(err, WorkspaceError::PermissionDenied), "{err:?}");
    let links: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_share_links WHERE asset_id = $1 AND id <> $2",
    )
    .bind(asset_id)
    .bind(link_id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(links, 0, "no link was created");
    env.finish().await;
}

/// While mira's revoke waits on the link row, she is deactivated: the link stays unrevoked.
/// The revoke takes the same gate, after the link lock, as a change does.
#[tokio::test]
async fn gate_deactivation_while_revoke_waits_on_the_link_row_refuses() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let (mira, _) = named(&env, OrgRole::Member, "mira").await;
    let (asset_id, link_id) = manager_link_fixture(&env, &owner, &mira).await;
    set_link(
        env.pool(),
        link_id,
        "UPDATE workspace_share_links SET expires_at = NULL WHERE id = $1",
    )
    .await;

    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_share_links WHERE id = $1 FOR UPDATE")
        .bind(link_id)
        .execute(&mut *hold)
        .await
        .unwrap();
    let ws = env.ws.clone();
    let caller = env.caller(&mira);
    let pending =
        tokio::spawn(async move { ws.revoke_share_link(&caller, asset_id, link_id).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    deactivate(&env, mira.id).await;
    drop(hold);

    let err = tokio::time::timeout(Duration::from_secs(10), pending)
        .await
        .expect("the revoke finishes")
        .unwrap()
        .expect_err("a deactivated caller is refused after the lock");
    assert!(matches!(err, WorkspaceError::PermissionDenied), "{err:?}");
    let revoked: bool = sqlx::query_scalar(
        "SELECT revoked_at IS NOT NULL FROM workspace_share_links WHERE id = $1",
    )
    .bind(link_id)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert!(!revoked, "the link was not revoked");
    env.finish().await;
}

/// Open by link id: a caller with no use row gets the same 404 as an unknown id, at once, even
/// while another connection holds the link row; a caller with a use row waits for the row and
/// then opens.
#[tokio::test]
async fn open_by_id_without_a_use_row_never_waits_on_the_link_lock() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let deal = doc(&env, &owner, "Deal memo", None).await;
    let made = link(&env, &owner, deal.id, AssetRole::Viewer).await;
    let (jordan, _) = named(&env, OrgRole::Member, "jordan").await;
    let (stranger, _) = named(&env, OrgRole::Member, "stranger").await;
    open(&env, &jordan, &made.token).await.unwrap();

    let mut hold = env.pool().begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_share_links WHERE id = $1 FOR UPDATE")
        .bind(made.link.id)
        .execute(&mut *hold)
        .await
        .unwrap();

    let ws = env.ws.clone();
    let caller = env.caller(&stranger);
    let link_id = made.link.id;
    let refused = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::spawn(async move { ws.open_share_link_by_id(&caller, link_id).await }),
    )
    .await
    .expect("a caller with no use row never waits on the link lock")
    .unwrap();
    assert!(
        matches!(refused, Err(WorkspaceError::NotFound)),
        "the same 404 as an unknown id: {refused:?}"
    );

    let ws = env.ws.clone();
    let caller = env.caller(&jordan);
    let waiting = tokio::spawn(async move { ws.open_share_link_by_id(&caller, link_id).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !waiting.is_finished(),
        "a caller with a use row waits on the link row"
    );
    drop(hold);
    let opened = tokio::time::timeout(Duration::from_secs(10), waiting)
        .await
        .expect("the open finishes after the hold releases")
        .unwrap()
        .expect("a caller with a use row opens by id");
    assert_eq!(opened.link.link_id, made.link.id);
    env.finish().await;
}
