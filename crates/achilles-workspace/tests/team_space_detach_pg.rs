#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Deleting a team converts its Spaces to private Spaces: files stay, the lead and direct
//! managers keep access, team-only members lose it, and a Space is never left managerless.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_contacts::Caller;
use achilles_contacts::teams::{CreateTeam, TeamService, UpdateTeam};
use achilles_core::asset_kind::AssetKind;
use achilles_core::meetings::BoxFuture;
use achilles_core::team_events::{TeamEventsError, TeamEventsRemoval};
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::spaces::{CreateSpace, SpaceMemberRole, SpaceVisibility, UpdateSpace};
use achilles_workspace::team_space::PgTeamSpaceProvisioner;
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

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

struct Env {
    db: TestDb,
    org: Uuid,
    perm: Arc<dyn PermissionService>,
    ws: WorkspaceService,
}

#[derive(Clone, Copy)]
struct Person {
    id: Uuid,
    role: OrgRole,
}

async fn write_org_tuples(pool: &PgPool, org: Uuid, user: Uuid, role: OrgRole) {
    let tuples = org_role_tuples(org, user, role).unwrap();
    if tuples.is_empty() {
        return;
    }
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

impl Env {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let org = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Detach Org')")
            .bind(org)
            .execute(&db.pool)
            .await
            .unwrap();
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
        let ws = WorkspaceService::new(db.pool.clone(), perm.clone(), WorkspaceHooks::default());
        Self { db, org, perm, ws }
    }

    async fn person(&self, role: OrgRole, display_name: &str) -> Person {
        self.person_with_status(role, display_name, "active").await
    }

    async fn person_with_status(&self, role: OrgRole, display_name: &str, status: &str) -> Person {
        let id = Uuid::now_v7();
        let email = format!("{}@detach.test", id.simple());
        let role_text = match role {
            OrgRole::Owner => "owner",
            OrgRole::Admin => "admin",
            OrgRole::Member => "member",
            OrgRole::Guest => "guest",
        };
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, 'test-hash', $3)",
        )
        .bind(id)
        .bind(display_name)
        .bind(status)
        .execute(&self.db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
             VALUES ($1, $2, $3, $4, true)",
        )
        .bind(Uuid::now_v7())
        .bind(id)
        .bind(&email)
        .bind(achilles_auth::email::normalize(&email))
        .execute(&self.db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(self.org)
            .bind(id)
            .bind(role_text)
            .execute(&self.db.pool)
            .await
            .unwrap();
        write_org_tuples(&self.db.pool, self.org, id, role).await;
        Person { id, role }
    }

    fn caller(&self, person: &Person) -> WorkspaceCaller {
        WorkspaceCaller {
            user_id: person.id,
            org_id: self.org,
            role: person.role,
            request_id: None,
        }
    }

    fn contacts_caller(&self, person: &Person) -> Caller {
        Caller {
            user_id: person.id,
            org_id: self.org,
            role: person.role,
            request_id: None,
        }
    }

    fn team_service(&self) -> TeamService {
        TeamService::new(self.db.pool.clone(), self.perm.clone())
            .with_space_provisioner(Arc::new(PgTeamSpaceProvisioner::new()))
    }

    async fn create_team(
        &self,
        caller: &Person,
        lead: &Person,
        members: &[Person],
        auto_space: bool,
    ) -> (Uuid, Option<Uuid>) {
        let team = self
            .team_service()
            .create(
                &self.contacts_caller(caller),
                CreateTeam {
                    handle: format!("t-{}", Uuid::now_v7().simple()),
                    name: "Detach Team".to_owned(),
                    description: String::new(),
                    lead_id: lead.id.to_string(),
                    member_ids: members.iter().map(|m| m.id.to_string()).collect(),
                    auto_space,
                },
            )
            .await
            .unwrap();
        (team.id, team.default_space_id)
    }

    async fn space_row(&self, space_id: Uuid) -> (String, Option<Uuid>, bool) {
        sqlx::query_as(
            "SELECT visibility, team_id, is_team_default FROM workspace_spaces WHERE id = $1",
        )
        .bind(space_id)
        .fetch_one(&self.db.pool)
        .await
        .unwrap()
    }

    async fn member_rows(&self, space_id: Uuid) -> Vec<(Uuid, String)> {
        sqlx::query_as(
            "SELECT user_id, role FROM workspace_space_members WHERE space_id = $1 ORDER BY user_id",
        )
        .bind(space_id)
        .fetch_all(&self.db.pool)
        .await
        .unwrap()
    }

    async fn tuple_count(
        &self,
        space_id: Uuid,
        relation: &str,
        subject_type: &str,
        subject_id: Uuid,
    ) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM permission_tuples \
             WHERE object_type = 'space' AND object_id = $1 AND relation = $2 \
               AND subject_type = $3 AND subject_id = $4",
        )
        .bind(space_id)
        .bind(relation)
        .bind(subject_type)
        .bind(subject_id)
        .fetch_one(&self.db.pool)
        .await
        .unwrap()
    }

    async fn deactivate(&self, person: &Person) {
        sqlx::query(
            "UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2",
        )
        .bind(self.org)
        .bind(person.id)
        .execute(&self.db.pool)
        .await
        .unwrap();
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

#[tokio::test]
async fn deleting_a_team_makes_its_space_private_and_keeps_lead_and_direct_managers() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let lead = env.person(OrgRole::Member, "Lead").await;
    let member = env.person(OrgRole::Member, "Member").await;
    let dave = env.person(OrgRole::Member, "Dave").await;
    let (team_id, space_id) = env.create_team(&owner, &lead, &[member], true).await;
    let space_id = space_id.expect("autoSpace creates the team Space");

    env.ws
        .set_space_member(
            &env.caller(&owner),
            space_id,
            dave.id,
            SpaceMemberRole::Manager,
        )
        .await
        .unwrap();
    let asset = env
        .ws
        .create_asset(
            &env.caller(&owner),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Kept file".to_owned(),
                space_id: Some(space_id),
            },
        )
        .await
        .unwrap();

    env.team_service()
        .delete(&env.contacts_caller(&owner), team_id, &NoEvents)
        .await
        .unwrap();

    let (visibility, space_team, is_default) = env.space_row(space_id).await;
    assert_eq!(visibility, "private", "the team Space becomes private");
    assert_eq!(space_team, None, "the team link is cleared");
    assert!(!is_default, "no team points at the Space any more");

    let members = env.member_rows(space_id).await;
    assert!(
        members.contains(&(lead.id, "manager".to_owned())),
        "the active lead is promoted to direct manager: {members:?}"
    );
    assert!(
        members.contains(&(dave.id, "manager".to_owned())),
        "the existing direct manager is kept: {members:?}"
    );

    assert_eq!(
        env.tuple_count(space_id, "manager", "user", lead.id).await,
        1,
        "the lead holds a direct manager tuple"
    );
    assert_eq!(
        env.tuple_count(space_id, "member", "team", team_id).await,
        0,
        "the team member userset is gone"
    );
    assert_eq!(
        env.tuple_count(space_id, "manager", "team", team_id).await,
        0,
        "the team lead userset is gone"
    );
    assert_eq!(
        env.tuple_count(space_id, "manager", "org", env.org).await,
        0,
        "the implicit org manager usersets are gone from a private Space"
    );

    let kept: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE id = $1 AND space_id = $2")
            .bind(asset.id)
            .bind(space_id)
            .fetch_one(&env.db.pool)
            .await
            .unwrap();
    assert_eq!(kept, 1, "the Space files stay in the Space");

    let detached_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE action = 'workspace.space_team_detached' AND object_id = $1",
    )
    .bind(space_id)
    .fetch_one(&env.db.pool)
    .await
    .unwrap();
    assert_eq!(detached_audits, 1, "the detach is audited");

    let lead_view = env
        .ws
        .get_space(&env.caller(&lead), space_id)
        .await
        .unwrap();
    assert!(
        lead_view.access.can_manage,
        "the lead manages the private Space"
    );
    assert!(
        env.ws
            .get_space(&env.caller(&member), space_id)
            .await
            .is_err(),
        "a team-only member loses access"
    );
    assert!(
        env.ws
            .get_space(&env.caller(&owner), space_id)
            .await
            .is_err(),
        "the deleting owner has no direct standing while an active lead remains"
    );
    env.finish().await;
}

#[tokio::test]
async fn deleting_a_team_without_an_active_lead_leaves_the_deleting_admin_as_manager() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let lead = env.person(OrgRole::Member, "Lead").await;
    let member = env.person(OrgRole::Member, "Member").await;
    let (team_id, space_id) = env.create_team(&owner, &lead, &[member], true).await;
    let space_id = space_id.expect("autoSpace creates the team Space");

    env.deactivate(&lead).await;

    env.team_service()
        .delete(&env.contacts_caller(&owner), team_id, &NoEvents)
        .await
        .unwrap();

    let (visibility, space_team, _) = env.space_row(space_id).await;
    assert_eq!(visibility, "private");
    assert_eq!(space_team, None);

    let members = env.member_rows(space_id).await;
    assert!(
        members.contains(&(owner.id, "manager".to_owned())),
        "the deleting admin becomes the direct manager: {members:?}"
    );
    assert_eq!(
        env.tuple_count(space_id, "manager", "user", owner.id).await,
        1,
        "the deleting admin holds a direct manager tuple"
    );
    let view = env
        .ws
        .get_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert!(
        view.access.can_manage,
        "the deleting admin manages the Space"
    );
    env.finish().await;
}

#[tokio::test]
async fn deleting_a_team_leaves_a_company_space_it_pointed_at_unchanged() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let lead = env.person(OrgRole::Member, "Lead").await;
    let company = env
        .ws
        .create_space(
            &env.caller(&owner),
            CreateSpace {
                name: "Company".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    let (team_id, _) = env.create_team(&owner, &lead, &[], false).await;
    env.team_service()
        .update(
            &env.contacts_caller(&owner),
            team_id,
            UpdateTeam {
                default_space_id: Some(Some(company.id.to_string())),
                ..UpdateTeam::default()
            },
        )
        .await
        .unwrap();

    env.team_service()
        .delete(&env.contacts_caller(&owner), team_id, &NoEvents)
        .await
        .unwrap();

    let (visibility, space_team, is_default) = env.space_row(company.id).await;
    assert_eq!(
        visibility, "company",
        "the company Space keeps its visibility"
    );
    assert_eq!(space_team, None);
    assert!(!is_default, "no team points at the company Space any more");
    assert_eq!(
        env.tuple_count(company.id, "member", "org", env.org).await,
        1,
        "the company Space keeps its org member userset"
    );
    env.finish().await;
}

#[tokio::test]
async fn a_legacy_team_space_without_a_team_is_listed_and_recovered_to_private() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let lead = env.person(OrgRole::Member, "Lead").await;
    let member = env.person(OrgRole::Member, "Member").await;
    let (team_id, _) = env.create_team(&owner, &lead, &[member], false).await;
    let legacy = env
        .ws
        .create_space(
            &env.caller(&owner),
            CreateSpace {
                name: "Legacy Space".to_owned(),
                description: None,
                visibility: SpaceVisibility::Team,
                default_access: None,
                team_id: Some(team_id),
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    env.ws
        .create_asset(
            &env.caller(&owner),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Kept file".to_owned(),
                space_id: Some(legacy.id),
            },
        )
        .await
        .unwrap();
    // The old detach: the team row goes, the FK clears team_id, visibility stays team.
    sqlx::query("DELETE FROM teams WHERE id = $1")
        .bind(team_id)
        .execute(&env.db.pool)
        .await
        .unwrap();
    let (visibility, space_team, _) = env.space_row(legacy.id).await;
    assert_eq!(
        (visibility.as_str(), space_team),
        ("team", None),
        "the legacy locked shape"
    );
    // A stale default flag would make every later visibility edit a 409; recovery clears it.
    sqlx::query("UPDATE workspace_spaces SET is_team_default = true WHERE id = $1")
        .bind(legacy.id)
        .execute(&env.db.pool)
        .await
        .unwrap();

    let denied = env
        .ws
        .list_space_recovery(&env.caller(&member), None, None)
        .await
        .unwrap_err();
    assert!(
        matches!(denied, WorkspaceError::PermissionDenied),
        "a regular member may not list recovery Spaces: {denied:?}"
    );

    let page = env
        .ws
        .list_space_recovery(&env.caller(&owner), None, None)
        .await
        .unwrap();
    let candidate = page
        .data
        .iter()
        .find(|c| c.id == legacy.id)
        .expect("the legacy Space needs recovery");
    assert!(candidate.legacy_broken, "the legacy shape is flagged");
    assert_eq!(candidate.visibility, SpaceVisibility::Team);
    assert_eq!(
        candidate.asset_count, 1,
        "the file count is carried, not titles"
    );

    let recovered = env
        .ws
        .recover_space(&env.caller(&owner), legacy.id)
        .await
        .unwrap();
    assert_eq!(recovered.visibility, SpaceVisibility::Private);
    assert_eq!(recovered.team_id, None);
    assert!(
        recovered.access.can_manage,
        "the recovering owner manages it"
    );

    let (visibility, space_team, is_default) = env.space_row(legacy.id).await;
    assert_eq!((visibility.as_str(), space_team), ("private", None));
    assert!(!is_default, "recovery clears the stale team-default flag");
    let members = env.member_rows(legacy.id).await;
    assert!(
        members.contains(&(owner.id, "manager".to_owned())),
        "the recovering owner is a direct manager: {members:?}"
    );
    assert_eq!(
        env.tuple_count(legacy.id, "manager", "org", env.org).await,
        0,
        "the stale org manager usersets are gone"
    );
    assert_eq!(
        env.tuple_count(legacy.id, "manager", "team", team_id).await,
        0,
        "the stale team usersets are gone"
    );
    let recovered_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE action = 'workspace.space_recovered' AND object_id = $1",
    )
    .bind(legacy.id)
    .fetch_one(&env.db.pool)
    .await
    .unwrap();
    assert_eq!(recovered_audits, 1, "the recovery is audited");

    // With the flag cleared, a later visibility edit is no longer refused as a team default.
    let edited = env
        .ws
        .update_space(
            &env.caller(&owner),
            legacy.id,
            UpdateSpace {
                visibility: Some(SpaceVisibility::Company),
                ..UpdateSpace::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(edited.visibility, SpaceVisibility::Company);

    let again = env
        .ws
        .recover_space(&env.caller(&owner), legacy.id)
        .await
        .unwrap_err();
    assert!(
        matches!(again, WorkspaceError::Conflict(_)),
        "a second recovery on the repaired Space is a conflict: {again:?}"
    );
    env.finish().await;
}

#[tokio::test]
async fn an_orphaned_private_space_is_recovered_and_a_healthy_one_is_refused() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let admin = env.person(OrgRole::Admin, "Admin").await;
    // An admin, so the creation policy lets them make the Space they will orphan.
    let manager = env.person(OrgRole::Admin, "Manager").await;
    let member = env.person(OrgRole::Member, "Member").await;

    let keeper = env.person(OrgRole::Member, "Keeper").await;
    // The manager creates the Space themself, so they are its only manager: a Space the
    // owner created would keep the owner as a second, active manager.
    let orphaned = env
        .ws
        .create_space(
            &env.caller(&manager),
            CreateSpace {
                name: "Orphaned".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    let healthy = env
        .ws
        .create_space(
            &env.caller(&owner),
            CreateSpace {
                name: "Healthy".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: vec![keeper.id],
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    env.deactivate(&manager).await;

    let page = env
        .ws
        .list_space_recovery(&env.caller(&admin), None, None)
        .await
        .unwrap();
    let ids: Vec<Uuid> = page.data.iter().map(|c| c.id).collect();
    assert!(
        ids.contains(&orphaned.id),
        "the orphaned Space is listed: {ids:?}"
    );
    assert!(
        !ids.contains(&healthy.id),
        "the healthy private Space is never listed: {ids:?}"
    );
    let orphan = page.data.iter().find(|c| c.id == orphaned.id).unwrap();
    assert!(
        !orphan.legacy_broken,
        "an orphaned private Space is not legacy-broken"
    );

    let refused = env
        .ws
        .recover_space(&env.caller(&admin), healthy.id)
        .await
        .unwrap_err();
    assert!(
        matches!(refused, WorkspaceError::Conflict(_)),
        "recovering a healthy private Space is a conflict: {refused:?}"
    );
    let denied = env
        .ws
        .recover_space(&env.caller(&member), orphaned.id)
        .await
        .unwrap_err();
    assert!(
        matches!(denied, WorkspaceError::PermissionDenied),
        "a regular member may not recover: {denied:?}"
    );

    let recovered = env
        .ws
        .recover_space(&env.caller(&admin), orphaned.id)
        .await
        .unwrap();
    assert_eq!(recovered.visibility, SpaceVisibility::Private);
    assert!(
        recovered.access.can_manage,
        "the recovering admin manages it"
    );
    let members = env.member_rows(orphaned.id).await;
    assert!(
        members.contains(&(admin.id, "manager".to_owned())),
        "the recovering admin is a direct manager: {members:?}"
    );
    env.finish().await;
}

#[tokio::test]
async fn an_invited_lead_does_not_suppress_the_deleting_admin_fallback() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    // Still invited: cannot sign in, so cannot act as the Space's manager either.
    let lead = env
        .person_with_status(OrgRole::Member, "Lead", "invited")
        .await;
    let member = env.person(OrgRole::Member, "Member").await;
    let (team_id, space_id) = env.create_team(&owner, &lead, &[member], true).await;
    let space_id = space_id.expect("autoSpace creates the team Space");

    env.team_service()
        .delete(&env.contacts_caller(&owner), team_id, &NoEvents)
        .await
        .unwrap();

    let (visibility, space_team, _) = env.space_row(space_id).await;
    assert_eq!((visibility.as_str(), space_team), ("private", None));
    let members = env.member_rows(space_id).await;
    assert!(
        members.contains(&(owner.id, "manager".to_owned())),
        "the deleting admin is the fallback manager: {members:?}"
    );
    assert!(
        !members.contains(&(lead.id, "manager".to_owned())),
        "the invited lead is not counted as an active manager: {members:?}"
    );
    let view = env
        .ws
        .get_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert!(
        view.access.can_manage,
        "the deleting admin manages the Space"
    );
    env.finish().await;
}

#[tokio::test]
async fn a_private_space_whose_only_manager_is_invited_needs_recovery() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let invited = env
        .person_with_status(OrgRole::Admin, "Invited", "invited")
        .await;
    // The invited admin creates the Space themself: they are its only manager.
    let space = env
        .ws
        .create_space(
            &env.caller(&invited),
            CreateSpace {
                name: "Invited Only".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    let page = env
        .ws
        .list_space_recovery(&env.caller(&owner), None, None)
        .await
        .unwrap();
    assert!(
        page.data.iter().any(|c| c.id == space.id),
        "a Space whose only manager is invited is listed"
    );
    let recovered = env
        .ws
        .recover_space(&env.caller(&owner), space.id)
        .await
        .unwrap();
    assert!(
        recovered.access.can_manage,
        "the recovering owner manages it"
    );
    env.finish().await;
}

/// Waits until some other backend is blocked on a lock held by this test's pool.
async fn wait_until_blocked(pool: &PgPool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock' \
               AND pid <> pg_backend_pid()",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting >= 1 {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the recover call never blocked on the held Space lock"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn a_caller_deactivated_while_waiting_for_the_space_lock_is_refused_recovery() {
    let env = Env::new().await;
    let admin = env.person(OrgRole::Admin, "Admin").await;
    let creator = env.person(OrgRole::Admin, "Creator").await;
    // An orphaned private Space: its only manager (the creator) is deactivated.
    let space = env
        .ws
        .create_space(
            &env.caller(&creator),
            CreateSpace {
                name: "Orphaned".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    env.deactivate(&creator).await;

    let mut holder = env.db.pool.begin().await.unwrap();
    // FOR KEY SHARE conflicts with FOR UPDATE (and does not conflict with FOR NO KEY UPDATE),
    // proving recover_space takes the full FOR UPDATE lock before rechecking the caller.
    sqlx::query("SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR KEY SHARE")
        .bind(env.org)
        .bind(space.id)
        .execute(&mut *holder)
        .await
        .unwrap();

    let ws = env.ws.clone();
    let caller = env.caller(&admin);
    let spawned = tokio::spawn(async move { ws.recover_space(&caller, space.id).await });
    wait_until_blocked(&env.db.pool).await;

    // Deactivated while the recover call waits on the lock: judged under the lock.
    env.deactivate(&admin).await;
    holder.commit().await.unwrap();

    let err = spawned.await.unwrap().unwrap_err();
    assert!(
        matches!(err, WorkspaceError::PermissionDenied),
        "a caller deactivated while waiting is refused: {err:?}"
    );
    env.finish().await;
}

#[tokio::test]
async fn recovery_judges_managers_from_tuples_not_member_rows() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let creator = env.person(OrgRole::Admin, "Creator").await;
    let keeper = env.person(OrgRole::Member, "Keeper").await;

    // Member rows gone, manager tuples still there: someone active can still act.
    let tuple_only = env
        .ws
        .create_space(
            &env.caller(&creator),
            CreateSpace {
                name: "Tuple Only".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: vec![keeper.id],
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_space_members WHERE space_id = $1")
        .bind(tuple_only.id)
        .execute(&env.db.pool)
        .await
        .unwrap();

    // Member row there, manager tuple gone: nobody can actually act.
    let row_only = env
        .ws
        .create_space(
            &env.caller(&creator),
            CreateSpace {
                name: "Row Only".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: vec![keeper.id],
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE object_type = 'space' AND object_id = $1 AND relation = 'manager' \
           AND subject_type = 'user' AND subject_id = $2",
    )
    .bind(row_only.id)
    .bind(keeper.id)
    .execute(&env.db.pool)
    .await
    .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE object_type = 'space' AND object_id = $1 AND relation = 'manager' \
           AND subject_type = 'user' AND subject_id = $2",
    )
    .bind(row_only.id)
    .bind(creator.id)
    .execute(&env.db.pool)
    .await
    .unwrap();
    sqlx::query("DELETE FROM workspace_space_members WHERE space_id = $1 AND user_id = $2")
        .bind(row_only.id)
        .bind(creator.id)
        .execute(&env.db.pool)
        .await
        .unwrap();

    let page = env
        .ws
        .list_space_recovery(&env.caller(&owner), None, None)
        .await
        .unwrap();
    let ids: Vec<Uuid> = page.data.iter().map(|c| c.id).collect();
    assert!(
        !ids.contains(&tuple_only.id),
        "an active manager tuple keeps the Space out of recovery: {ids:?}"
    );
    assert!(
        ids.contains(&row_only.id),
        "a member row without a manager tuple does not keep the Space out: {ids:?}"
    );

    let refused = env
        .ws
        .recover_space(&env.caller(&owner), tuple_only.id)
        .await
        .unwrap_err();
    assert!(
        matches!(refused, WorkspaceError::Conflict(_)),
        "recovering the tuple-held Space is a conflict: {refused:?}"
    );
    let recovered = env
        .ws
        .recover_space(&env.caller(&owner), row_only.id)
        .await
        .unwrap();
    assert!(
        recovered.access.can_manage,
        "the recovering owner manages it"
    );
    let read_back = env
        .ws
        .get_space(&env.caller(&owner), row_only.id)
        .await
        .unwrap();
    assert!(
        read_back.access.can_manage,
        "subsequent Space read confirms real manager tuple access"
    );

    // Same divergence when the recovering admin ALREADY has a manager member row
    // whose manager tuple is missing: diffing against actual DB tuples restores it.
    let self_row_only = env
        .ws
        .create_space(
            &env.caller(&owner),
            CreateSpace {
                name: "Self Row Only".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE object_type = 'space' AND object_id = $1",
    )
    .bind(self_row_only.id)
    .execute(&env.db.pool)
    .await
    .unwrap();
    env.ws
        .recover_space(&env.caller(&owner), self_row_only.id)
        .await
        .unwrap();
    let self_read_back = env
        .ws
        .get_space(&env.caller(&owner), self_row_only.id)
        .await
        .unwrap();
    assert!(
        self_read_back.access.can_manage,
        "recovering admin with pre-existing diverged member row regains real Space access"
    );
    env.finish().await;
}

#[tokio::test]
async fn recovery_cursor_rejects_foreign_malformed_and_unknown_field_cursors() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let encode = |value: serde_json::Value| {
        achilles_workspace::lists::cursor::encode_payload(&value).unwrap()
    };
    // The ordinary Spaces list cursor shape: {v, s, k, id} with no recovery scope.
    let foreign = encode(serde_json::json!({
        "v": 1, "s": "name", "k": "Handbook", "id": Uuid::now_v7(),
    }));
    let no_scope = encode(serde_json::json!({
        "v": 1, "k": "Handbook", "id": Uuid::now_v7(),
    }));
    let unknown_field = encode(serde_json::json!({
        "v": 1, "scope": "space_recovery", "k": "Handbook", "id": Uuid::now_v7(), "extra": 1,
    }));
    let empty_key = encode(serde_json::json!({
        "v": 1, "scope": "space_recovery", "k": "", "id": Uuid::now_v7(),
    }));
    let invalid_uuid = encode(serde_json::json!({
        "v": 1, "scope": "space_recovery", "k": "Handbook", "id": "not-a-uuid",
    }));
    let wrong_scope = encode(serde_json::json!({
        "v": 1, "scope": "spaces", "k": "Handbook", "id": Uuid::now_v7(),
    }));
    for (label, cursor) in [
        ("foreign spaces cursor", foreign.as_str()),
        ("missing scope", no_scope.as_str()),
        ("wrong scope", wrong_scope.as_str()),
        ("unknown field", unknown_field.as_str()),
        ("empty key", empty_key.as_str()),
        ("invalid uuid", invalid_uuid.as_str()),
        ("garbage", "!!!not-base64!!!"),
    ] {
        let err = env
            .ws
            .list_space_recovery(&env.caller(&owner), None, Some(cursor))
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::Invalid(_)),
            "{label} is a 400 cursor error: {err:?}"
        );
    }
    env.finish().await;
}
