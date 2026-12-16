//! Fixtures shared by the acceptance modules: a migrated database per test, people with org
//! tuples written through the tuple writer (plan 14.4), and the services under test.
//! Written by the lead before the build; do not edit to make a test pass.

use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::org_tuples::org_role_tuples;
use achilles_auth::{AuthService, AuthSettings, LogOnly, NoopMembershipHook, OrgRole};
use achilles_contacts::Caller;
use achilles_contacts::admin::OrgAdminService;
use achilles_contacts::teams::{CreateTeam, Team, TeamService};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, PgPermissionService, PgTupleWriter, Relation,
    Subject, SubjectType,
};
use achilles_workspace::lists::{AssetListQuery, AssetSort, View};
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, Space, SpaceVisibility};
use achilles_workspace::team_space::PgTeamSpaceProvisioner;
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;

/// One organization, its database and the services under test, on one migrated database.
pub struct Env {
    pub db: TestDb,
    pub org: Uuid,
    pub perm: Arc<dyn PermissionService>,
    pub ws: WorkspaceService,
}

/// A person of the org: an active user with a membership and the org tuples for the role.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Person {
    pub id: Uuid,
    pub role: OrgRole,
}

impl Env {
    pub async fn new() -> Self {
        Self::with_hooks(WorkspaceHooks::default()).await
    }

    pub async fn with_hooks(hooks: WorkspaceHooks) -> Self {
        let db = TestDb::new().await;
        let org = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(org)
            .bind("Acceptance Org")
            .execute(&db.pool)
            .await
            .unwrap();
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
        let ws = WorkspaceService::new(db.pool.clone(), perm.clone(), hooks);
        Self { db, org, perm, ws }
    }

    pub fn pool(&self) -> &PgPool {
        &self.db.pool
    }

    pub fn org_id(&self) -> OrgId {
        OrgId::new(self.org).unwrap()
    }

    /// An active person with `role` in this org, and the org tuples `org_role_tuples` gives them.
    pub async fn person(&self, role: OrgRole) -> Person {
        let id = Uuid::now_v7();
        insert_member(&self.db.pool, self.org, id, role).await;
        write_org_tuples(&self.db.pool, self.org, id, role).await;
        Person { id, role }
    }

    /// The caller the HTTP layer builds for `person`.
    pub fn caller(&self, person: &Person) -> WorkspaceCaller {
        WorkspaceCaller {
            user_id: person.id,
            org_id: self.org,
            role: person.role,
            request_id: None,
        }
    }

    /// The caller the contacts services take for `person`.
    pub fn contacts_caller(&self, person: &Person) -> Caller {
        Caller {
            user_id: person.id,
            org_id: self.org,
            role: person.role,
            request_id: None,
        }
    }

    /// The team service with the real Space provisioner, as production wires it.
    pub fn team_service(&self) -> TeamService {
        TeamService::new(self.db.pool.clone(), self.perm.clone())
            .with_space_provisioner(Arc::new(PgTeamSpaceProvisioner::new()))
    }

    /// The admin service with a quiet mail transport and no membership hook.
    pub fn admin_service(&self) -> OrgAdminService {
        let auth = Arc::new(AuthService::new(
            self.db.pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: "http://web.allowed.test".to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        OrgAdminService::new(self.db.pool.clone(), auth, Arc::new(NoopMembershipHook))
    }

    pub async fn finish(self) {
        self.db.finish().await;
    }
}

/// The permission subject of `person`: `guest:U` for a guest, `user:U` otherwise.
pub fn subject(person: &Person) -> Subject {
    let kind = if person.role == OrgRole::Guest {
        SubjectType::Guest
    } else {
        SubjectType::User
    };
    Subject::new(kind, person.id).unwrap()
}

pub fn object(object_type: &str, id: Uuid) -> ObjectRef {
    ObjectRef::new(ObjectType::new(object_type).unwrap(), id).unwrap()
}

pub fn space_ref(id: Uuid) -> ObjectRef {
    object("space", id)
}

pub fn asset_ref(id: Uuid) -> ObjectRef {
    object("asset", id)
}

/// `check(person, relation, object)` through the permission service.
pub async fn check(env: &Env, person: &Person, relation: &str, object: &ObjectRef) -> bool {
    let relation = Relation::new(relation).unwrap();
    env.perm
        .check(env.org_id(), &subject(person), &relation, object)
        .await
        .unwrap()
}

/// Inserts an active user with a primary email and an `org_members` row for `org`. Writes no
/// tuples: tests that need them call [`write_org_tuples`], and fixture rows use SQL only.
pub async fn insert_member(pool: &PgPool, org: Uuid, user: Uuid, role: OrgRole) {
    let email = format!("{}@acceptance.test", user.simple());
    insert_member_with_email(pool, org, user, role, &email).await;
}

/// The same as [`insert_member`] with the primary email `email`, stored as given in `email` and
/// normalized as the sign-up path normalizes it (W4-2b sharing tests need a known address).
pub async fn insert_member_with_email(
    pool: &PgPool,
    org: Uuid,
    user: Uuid,
    role: OrgRole,
    email: &str,
) {
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, $2, 'test-hash', 'active')",
    )
    .bind(user)
    .bind(format!("Person {}", user.simple()))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(email)
    .bind(achilles_auth::email::normalize(email))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .bind(role_text(role))
        .execute(pool)
        .await
        .unwrap();
}

/// The spelling stored in `org_members.role`.
pub fn role_text(role: OrgRole) -> &'static str {
    match role {
        OrgRole::Owner => "owner",
        OrgRole::Admin => "admin",
        OrgRole::Member => "member",
        OrgRole::Guest => "guest",
    }
}

/// Writes the org tuples of `role` for `user` through the tuple writer, as the invite path does.
pub async fn write_org_tuples(pool: &PgPool, org: Uuid, user: Uuid, role: OrgRole) {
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

/// A `CreateSpace` with the given name and visibility and every optional field left empty.
pub fn new_space(name: &str, visibility: SpaceVisibility) -> CreateSpace {
    CreateSpace {
        name: name.to_owned(),
        description: None,
        visibility,
        default_access: None,
        team_id: None,
        icon: None,
        manager_ids: Vec::new(),
        member_ids: Vec::new(),
    }
}

/// Creates a Space as `caller` and returns it.
pub async fn create_space(env: &Env, caller: &Person, input: CreateSpace) -> Space {
    env.ws
        .create_space(&env.caller(caller), input)
        .await
        .unwrap()
}

/// Creates a team with `lead` and the given members through the team service.
pub async fn create_team(
    env: &Env,
    caller: &Person,
    lead: &Person,
    members: &[Person],
    auto_space: bool,
) -> Team {
    let handle = format!("t-{}", Uuid::now_v7().simple());
    env.team_service()
        .create(
            &env.contacts_caller(caller),
            CreateTeam {
                handle,
                name: "Acceptance Team".to_owned(),
                description: String::new(),
                lead_id: lead.id.to_string(),
                member_ids: members.iter().map(|m| m.id.to_string()).collect(),
                auto_space,
            },
        )
        .await
        .unwrap()
}

/// Gives `person`'s company Space view or edit access, the default the HTTP tests use.
pub fn view_space(name: &str) -> CreateSpace {
    CreateSpace {
        default_access: Some(DefaultAccess::View),
        ..new_space(name, SpaceVisibility::Company)
    }
}

/// A list query over `view` with no filters, the default sort and 50 rows.
pub fn query(view: View) -> AssetListQuery {
    AssetListQuery {
        view,
        space_id: None,
        q: None,
        kinds: Vec::new(),
        owner_id: None,
        sort: AssetSort::default(),
        limit: 50,
    }
}

/// Counts the rows of a SQL query that returns one `bigint`, bound to `id`.
pub async fn count_by_id(pool: &PgPool, sql: &str, id: Uuid) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Counts the `permission.revoked` outbox rows of `org`.
pub async fn revoked_outbox_rows(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE event_type = 'permission.revoked' AND org_id = $1",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap()
}
