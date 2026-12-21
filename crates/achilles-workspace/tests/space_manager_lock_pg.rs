#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A Space mutation judges the caller's manager role again under the Space row
//! lock: a removal committed while waiting for the lock must refuse the rename,
//! member writes and the asset restore, writing and auditing nothing.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::assets::CreateAssetInput;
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
        let email = format!("{}@lock.test", id.simple());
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

    /// Owner, a manager, and a private Space the manager manages.
    async fn manager_space(&self) -> (Person, Person, Uuid) {
        let owner = self.person(OrgRole::Owner, "Owner").await;
        let manager = self.person(OrgRole::Member, "Manager").await;
        let space_id = self.private_space(&owner, &manager, None).await;
        (owner, manager, space_id)
    }

    /// A trashed asset owned by `owner` in the Space: the restore caller below is
    /// a non-owner manager, so being the owner cannot answer for them.
    async fn trashed_asset_in(&self, owner: &Person, space_id: Uuid) -> Uuid {
        let owner_caller = self.caller(owner);
        let view = self
            .ws
            .create_asset(
                &owner_caller,
                CreateAssetInput {
                    kind: AssetKind::Doc,
                    title: "Plan".to_owned(),
                    space_id: Some(space_id),
                },
            )
            .await
            .unwrap();
        self.ws.trash_asset(&owner_caller, view.id).await.unwrap();
        view.id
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

/// Waits until `count` other backends are blocked on a lock: the spawned callers
/// have passed their pre-lock checks and are waiting for the held Space row.
async fn wait_until_blocked_count(pool: &PgPool, count: i64) {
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
        if waiting >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "caller never blocked on the Space lock"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// What the staged interleaving commits for the caller while it waits.
#[derive(Clone, Copy)]
enum Removal {
    /// Manager demoted to member: member row and tuples in one transaction.
    DemoteToMember,
    /// Manager removed entirely: member row and every Space tuple for the user
    /// in one transaction, so neither manager nor viewer remains.
    RemoveCompletely,
}

/// The committed removal, in one transaction. Written directly because the
/// service removal would itself queue on the held Space lock.
async fn apply_removal(pool: &PgPool, org: Uuid, space_id: Uuid, user: Uuid, removal: Removal) {
    let mut tx = pool.begin().await.unwrap();
    let member_sql = match removal {
        Removal::DemoteToMember => {
            "UPDATE workspace_space_members SET role = 'member', updated_at = now() \
             WHERE org_id = $1 AND space_id = $2 AND user_id = $3"
        }
        Removal::RemoveCompletely => {
            "DELETE FROM workspace_space_members \
             WHERE org_id = $1 AND space_id = $2 AND user_id = $3"
        }
    };
    sqlx::query(member_sql)
        .bind(org)
        .bind(space_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    // Demotion deletes only the manager tuple; full removal deletes them all.
    let relation: Option<&str> = match removal {
        Removal::DemoteToMember => Some("manager"),
        Removal::RemoveCompletely => None,
    };
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
           AND subject_type = 'user' AND subject_id = $3 AND subject_relation IS NULL \
           AND ($4::text IS NULL OR relation = $4)",
    )
    .bind(org)
    .bind(space_id)
    .bind(user)
    .bind(relation)
    .execute(&mut *tx)
    .await
    .unwrap();
    if matches!(removal, Removal::DemoteToMember) {
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id, \
              subject_relation) VALUES ($1, $2, 'space', $3, 'member', 'user', $4, NULL) \
             ON CONFLICT DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(space_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

/// Runs `future` against the held Space row: waits until it blocks on the row,
/// commits `removal`, releases the row, and returns its result.
async fn staged<T, F>(
    pool: &PgPool,
    org: Uuid,
    space_id: Uuid,
    removed_user: Uuid,
    removal: Removal,
    future: F,
) -> Result<T, WorkspaceError>
where
    T: Send + 'static,
    F: Future<Output = Result<T, WorkspaceError>> + Send + 'static,
{
    let holder = hold_space_lock(pool, org, space_id).await;
    let task = tokio::spawn(future);
    wait_until_blocked_count(pool, 1).await;
    apply_removal(pool, org, space_id, removed_user, removal).await;
    holder.commit().await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged call finished")
        .expect("the staged call task panicked")
}

async fn audit_count(pool: &PgPool, action: &str, object_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = $1 AND object_id = $2")
        .bind(action)
        .bind(object_id)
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

async fn space_name(pool: &PgPool, space_id: Uuid) -> String {
    sqlx::query_scalar("SELECT name FROM workspace_spaces WHERE id = $1")
        .bind(space_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_rename_by_a_manager_removed_while_waiting_for_the_space_lock_is_refused() {
    let env = Env::new().await;
    let (_owner, manager, space_id) = env.manager_space().await;
    let manager_caller = env.caller(&manager);
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();
    let result = staged(
        &pool,
        env.org,
        space_id,
        manager.id,
        Removal::DemoteToMember,
        async move {
            ws.update_space(
                &manager_caller,
                space_id,
                UpdateSpace {
                    name: Some("Renamed by an ex-manager".to_owned()),
                    ..UpdateSpace::default()
                },
            )
            .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a manager removed before the lock was granted cannot rename, got {result:?}"
    );
    assert_eq!(space_name(&pool, space_id).await, "Original");
    assert_eq!(
        audit_count(&pool, "workspace.space_updated", space_id).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_rename_by_a_manager_fully_removed_while_waiting_is_not_found() {
    let env = Env::new().await;
    let (_owner, manager, space_id) = env.manager_space().await;
    let manager_caller = env.caller(&manager);
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();
    let result = staged(
        &pool,
        env.org,
        space_id,
        manager.id,
        Removal::RemoveCompletely,
        async move {
            ws.update_space(
                &manager_caller,
                space_id,
                UpdateSpace {
                    name: Some("Renamed by a removed manager".to_owned()),
                    ..UpdateSpace::default()
                },
            )
            .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::NotFound)),
        "a manager fully removed before the lock cannot view the private Space, got {result:?}"
    );
    assert_eq!(space_name(&pool, space_id).await, "Original");
    assert_eq!(member_role(&pool, space_id, manager.id).await, None);
    assert_eq!(
        audit_count(&pool, "workspace.space_updated", space_id).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_member_set_by_a_manager_removed_while_waiting_for_the_space_lock_is_refused() {
    let env = Env::new().await;
    let (_owner, manager, space_id) = env.manager_space().await;
    let target = env.person(OrgRole::Member, "Target").await;
    let manager_caller = env.caller(&manager);
    let target_id = target.id;
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();
    let result = staged(
        &pool,
        env.org,
        space_id,
        manager.id,
        Removal::DemoteToMember,
        async move {
            ws.set_space_member(
                &manager_caller,
                space_id,
                target_id,
                SpaceMemberRole::Member,
            )
            .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a manager removed before the lock was granted cannot set members, got {result:?}"
    );
    assert_eq!(member_role(&pool, space_id, target.id).await, None);
    assert_eq!(
        audit_count(&pool, "workspace.space_member_set", space_id).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_member_removal_by_a_manager_removed_while_waiting_for_the_space_lock_is_refused() {
    let env = Env::new().await;
    let (owner, manager, space_id) = env.manager_space().await;
    let target = env.person(OrgRole::Member, "Target").await;
    env.ws
        .set_space_member(
            &env.caller(&owner),
            space_id,
            target.id,
            SpaceMemberRole::Member,
        )
        .await
        .unwrap();
    let manager_caller = env.caller(&manager);
    let target_id = target.id;
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();
    let result = staged(
        &pool,
        env.org,
        space_id,
        manager.id,
        Removal::DemoteToMember,
        async move {
            ws.remove_space_member(&manager_caller, space_id, target_id)
                .await
        },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a manager removed before the lock was granted cannot remove members, got {result:?}"
    );
    assert_eq!(
        member_role(&pool, space_id, target.id).await.as_deref(),
        Some("member")
    );
    assert_eq!(
        audit_count(&pool, "workspace.space_member_removed", space_id).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_restore_by_a_manager_removed_while_waiting_for_the_space_lock_is_refused() {
    let env = Env::new().await;
    let (owner, manager, space_id) = env.manager_space().await;
    let asset_id = env.trashed_asset_in(&owner, space_id).await;
    let manager_caller = env.caller(&manager);
    let ws = env.spawned_service();
    let pool = env.db.pool.clone();
    let result = staged(
        &pool,
        env.org,
        space_id,
        manager.id,
        Removal::DemoteToMember,
        async move { ws.restore_asset(&manager_caller, asset_id).await },
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a manager removed before the Space lock was granted cannot restore, got {result:?}"
    );
    let trashed: bool =
        sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
            .bind(asset_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(trashed, "the asset stays in Trash");
    assert_eq!(
        audit_count(&pool, "workspace.asset_restored", asset_id).await,
        0
    );
    env.finish().await;
}

#[path = "space_manager_lock_pg/more.rs"]
mod more;
