#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A Space mutation judges the caller's manager role again under the Space row
//! lock: a removal committed while the caller waited for the lock (or before it
//! asked for the lock) must refuse the rename, the member set and the member
//! removal, writing nothing and auditing nothing. Needs `--features pg-tests`
//! and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::spaces::{CreateSpace, SpaceMemberRole, SpaceVisibility, UpdateSpace};
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

struct Env {
    db: TestDb,
    org: Uuid,
    perm: Arc<dyn PermissionService>,
    ws: WorkspaceService,
}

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
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Lock Org')")
            .bind(org)
            .execute(&db.pool)
            .await
            .unwrap();
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
        let ws = WorkspaceService::new(db.pool.clone(), perm.clone(), WorkspaceHooks::default());
        Self { db, org, perm, ws }
    }

    async fn person(&self, role: OrgRole, display_name: &str) -> Person {
        let id = Uuid::now_v7();
        let role_text = match role {
            OrgRole::Owner => "owner",
            OrgRole::Admin => "admin",
            OrgRole::Member => "member",
            OrgRole::Guest => "guest",
        };
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, 'test-hash', 'active')",
        )
        .bind(id)
        .bind(display_name)
        .execute(&self.db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
             VALUES ($1, $2, $3, $4, true)",
        )
        .bind(Uuid::now_v7())
        .bind(id)
        .bind(format!("{}@lock.test", id.simple()))
        .bind(achilles_auth::email::normalize(&format!(
            "{}@lock.test",
            id.simple()
        )))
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

    fn spawned_service(&self) -> WorkspaceService {
        WorkspaceService::new(
            self.db.pool.clone(),
            self.perm.clone(),
            WorkspaceHooks::default(),
        )
    }

    /// A private Space the owner created, with `manager` as a manager member and
    /// `member` (when named) as a plain member.
    async fn private_space(
        &self,
        owner: &Person,
        manager: &Person,
        member: Option<&Person>,
    ) -> Uuid {
        let space = self
            .ws
            .create_space(
                &self.caller(owner),
                CreateSpace {
                    name: "Original".to_owned(),
                    description: None,
                    visibility: SpaceVisibility::Private,
                    default_access: None,
                    team_id: None,
                    icon: None,
                    manager_ids: vec![manager.id],
                    member_ids: member.map_or_else(Vec::new, |m| vec![m.id]),
                },
            )
            .await
            .unwrap();
        space.id
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

/// Locks the Space row the way every Space mutation does, in a transaction the
/// caller commits only when the staged interleaving is complete.
async fn hold_space_lock(
    pool: &PgPool,
    org: Uuid,
    space_id: Uuid,
) -> sqlx::Transaction<'_, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE")
        .bind(org)
        .bind(space_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx
}

/// Waits until some other backend is blocked on a lock: the spawned caller has
/// passed its pre-lock checks and is waiting for the Space row this test holds.
async fn wait_until_blocked(pool: &PgPool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock' \
               AND pid <> pg_backend_pid()",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting > 0 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "the caller never blocked on the Space row lock"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The committed removal the interleaving needs: `user` demoted from manager to
/// member of the Space (member row and tuples together, the diff a member write
/// applies). Written directly because the service removal would itself queue on
/// the Space lock this test holds; in production the same committed state is
/// reached when the remover acquires the row before the caller does.
async fn demote_manager_to_member(pool: &PgPool, org: Uuid, space_id: Uuid, user: Uuid) {
    sqlx::query(
        "UPDATE workspace_space_members SET role = 'member', updated_at = now() \
         WHERE org_id = $1 AND space_id = $2 AND user_id = $3",
    )
    .bind(org)
    .bind(space_id)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
           AND relation = 'manager' AND subject_type = 'user' \
           AND subject_id = $3 AND subject_relation IS NULL",
    )
    .bind(org)
    .bind(space_id)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
         VALUES ($1, $2, 'space', $3, 'member', 'user', $4, NULL) \
         ON CONFLICT DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(space_id)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
}

async fn audit_count(pool: &PgPool, action: &str, space_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = $1 AND object_id = $2")
        .bind(action)
        .bind(space_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn member_role(pool: &PgPool, space_id: Uuid, user: Uuid) -> Option<String> {
    sqlx::query_scalar(
        "SELECT role FROM workspace_space_members WHERE space_id = $1 AND user_id = $2",
    )
    .bind(space_id)
    .bind(user)
    .fetch_optional(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_rename_by_a_manager_removed_while_waiting_for_the_space_lock_is_refused() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let space_id = env.private_space(&owner, &manager, None).await;
    let manager_caller = env.caller(&manager);
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();

    let holder = hold_space_lock(&pool, env.org, space_id).await;
    let task = tokio::spawn(async move {
        ws.update_space(
            &manager_caller,
            space_id,
            UpdateSpace {
                name: Some("Renamed by an ex-manager".to_owned()),
                ..UpdateSpace::default()
            },
        )
        .await
    });
    wait_until_blocked(&pool).await;
    demote_manager_to_member(&pool, env.org, space_id, manager.id).await;
    holder.commit().await.unwrap();

    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the rename finished")
        .expect("the rename task panicked");
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a manager removed before the lock was granted cannot rename, got {result:?}"
    );
    let name: String = sqlx::query_scalar("SELECT name FROM workspace_spaces WHERE id = $1")
        .bind(space_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(name, "Original", "the Space keeps its name");
    assert_eq!(
        audit_count(&pool, "workspace.space_updated", space_id).await,
        0,
        "no space_updated audit row is written"
    );
    env.finish().await;
}

#[tokio::test]
async fn a_member_set_by_a_manager_removed_while_waiting_for_the_space_lock_is_refused() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let target = env.person(OrgRole::Member, "Target").await;
    let space_id = env.private_space(&owner, &manager, None).await;
    let manager_caller = env.caller(&manager);
    let target_id = target.id;
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();

    let holder = hold_space_lock(&pool, env.org, space_id).await;
    let task = tokio::spawn(async move {
        ws.set_space_member(
            &manager_caller,
            space_id,
            target_id,
            SpaceMemberRole::Member,
        )
        .await
    });
    wait_until_blocked(&pool).await;
    demote_manager_to_member(&pool, env.org, space_id, manager.id).await;
    holder.commit().await.unwrap();

    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the member set finished")
        .expect("the member set task panicked");
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a manager removed before the lock was granted cannot set members, got {result:?}"
    );
    assert_eq!(
        member_role(&pool, space_id, target.id).await,
        None,
        "no member row is written for the target"
    );
    assert_eq!(
        audit_count(&pool, "workspace.space_member_set", space_id).await,
        0,
        "no space_member_set audit row is written"
    );
    env.finish().await;
}

#[tokio::test]
async fn a_member_removal_by_a_manager_removed_while_waiting_for_the_space_lock_is_refused() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let target = env.person(OrgRole::Member, "Target").await;
    let space_id = env.private_space(&owner, &manager, Some(&target)).await;
    let manager_caller = env.caller(&manager);
    let target_id = target.id;
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();

    let holder = hold_space_lock(&pool, env.org, space_id).await;
    let task = tokio::spawn(async move {
        ws.remove_space_member(&manager_caller, space_id, target_id)
            .await
    });
    wait_until_blocked(&pool).await;
    demote_manager_to_member(&pool, env.org, space_id, manager.id).await;
    holder.commit().await.unwrap();

    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the member removal finished")
        .expect("the member removal task panicked");
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a manager removed before the lock was granted cannot remove members, got {result:?}"
    );
    assert_eq!(
        member_role(&pool, space_id, target.id).await.as_deref(),
        Some("member"),
        "the target keeps their member row"
    );
    assert_eq!(
        audit_count(&pool, "workspace.space_member_removed", space_id).await,
        0,
        "no space_member_removed audit row is written"
    );
    env.finish().await;
}
