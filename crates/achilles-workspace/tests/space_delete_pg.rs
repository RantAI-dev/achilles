#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Deleting a Space: a manager-only permanent delete of an empty Space, judged again
//! under `workspace_spaces FOR UPDATE`, refused for a team default, a Space holding
//! files (Trash included) or a legally held Space, revoking every tuple it held.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{BoxFuture, LegalHoldGuard, StorageHookError};
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

/// A legal-hold guard holding exactly the given objects.
struct HoldingGuard(Arc<HashSet<Uuid>>);

impl LegalHoldGuard<PgConnection> for HoldingGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            Ok(ids
                .iter()
                .copied()
                .filter(|id| self.0.contains(id))
                .collect())
        })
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
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Delete Org')")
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
        let email = format!("{}@delete.test", id.simple());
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

    fn service_with(&self, hooks: WorkspaceHooks) -> WorkspaceService {
        WorkspaceService::new(self.db.pool.clone(), self.perm.clone(), hooks)
    }

    async fn space(&self, creator: &Person, input: CreateSpace) -> Uuid {
        self.ws
            .create_space(&self.caller(creator), input)
            .await
            .unwrap()
            .id
    }

    fn company_space(&self, name: &str) -> CreateSpace {
        CreateSpace {
            name: name.to_owned(),
            description: None,
            visibility: SpaceVisibility::Company,
            default_access: None,
            team_id: None,
            icon: None,
            manager_ids: Vec::new(),
            member_ids: Vec::new(),
        }
    }

    fn private_space(&self, name: &str, manager: &Person, member: Option<&Person>) -> CreateSpace {
        CreateSpace {
            name: name.to_owned(),
            description: None,
            visibility: SpaceVisibility::Private,
            default_access: None,
            team_id: None,
            icon: None,
            manager_ids: vec![manager.id],
            member_ids: member.map_or_else(Vec::new, |m| vec![m.id]),
        }
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

async fn space_exists(pool: &PgPool, space_id: Uuid) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM workspace_spaces WHERE id = $1)")
        .bind(space_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn member_count(pool: &PgPool, space_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_space_members WHERE space_id = $1")
        .bind(space_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn tuple_count(pool: &PgPool, org: Uuid, space_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'space' AND object_id = $2",
    )
    .bind(org)
    .bind(space_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn audit_count(pool: &PgPool, action: &str, space_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = $1 AND object_id = $2")
        .bind(action)
        .bind(space_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn revoked_outbox_count(pool: &PgPool, org: Uuid, space_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events \
         WHERE org_id = $1 AND event_type = 'permission.revoked' \
           AND payload->>'objectType' = 'space' AND payload->>'objectId' = $2",
    )
    .bind(org)
    .bind(space_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Asserts a deleted Space left nothing behind: no row, no members, no tuples, its
/// audit and revocations recorded, and reads answer 404.
async fn assert_deleted(env: &Env, space_id: Uuid) {
    let pool = &env.db.pool;
    assert!(!space_exists(pool, space_id).await, "the Space row is gone");
    assert_eq!(
        member_count(pool, space_id).await,
        0,
        "member rows are gone"
    );
    assert_eq!(
        tuple_count(pool, env.org, space_id).await,
        0,
        "every Space tuple is gone"
    );
    assert_eq!(
        audit_count(pool, "workspace.space_deleted", space_id).await,
        1,
        "the deletion is audited once"
    );
    assert!(
        revoked_outbox_count(pool, env.org, space_id).await > 0,
        "revocations reached the outbox"
    );
}

#[tokio::test]
async fn a_manager_deletes_an_empty_company_space() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let space_id = env.space(&owner, env.company_space("Handbook")).await;
    let shown = env
        .ws
        .get_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert!(
        !shown.is_team_default,
        "a plain company Space is no team default"
    );

    env.ws
        .delete_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert_deleted(&env, space_id).await;
    let gone = env.ws.get_space(&env.caller(&owner), space_id).await;
    assert!(
        matches!(gone, Err(WorkspaceError::NotFound)),
        "a deleted Space reads as not found, got {gone:?}"
    );
    env.finish().await;
}

#[tokio::test]
async fn a_manager_deletes_an_empty_private_space() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let member = env.person(OrgRole::Member, "Member").await;
    let space_id = env
        .space(
            &owner,
            env.private_space("Council", &manager, Some(&member)),
        )
        .await;
    assert!(member_count(&env.db.pool, space_id).await >= 2);

    // The named manager, not the creator, deletes it.
    env.ws
        .delete_space(&env.caller(&manager), space_id)
        .await
        .unwrap();
    assert_deleted(&env, space_id).await;
    env.finish().await;
}

#[tokio::test]
async fn a_manager_deletes_an_empty_team_space_that_is_no_default() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let team_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO teams (id, org_id, handle, name, lead_id) VALUES ($1, $2, 'room', 'Room Team', $3)",
    )
    .bind(team_id)
    .bind(env.org)
    .bind(owner.id)
    .execute(&env.db.pool)
    .await
    .unwrap();
    let space_id = env
        .space(
            &owner,
            CreateSpace {
                name: "Room".to_owned(),
                description: None,
                visibility: SpaceVisibility::Team,
                default_access: None,
                team_id: Some(team_id),
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await;
    let shown = env
        .ws
        .get_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert!(
        !shown.is_team_default,
        "a hand-made team Space is no default"
    );

    env.ws
        .delete_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert_deleted(&env, space_id).await;
    env.finish().await;
}

#[tokio::test]
async fn a_non_viewer_gets_not_found_and_non_managers_get_denied() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let member = env.person(OrgRole::Member, "Member").await;
    let outsider = env.person(OrgRole::Member, "Outsider").await;
    let space_id = env
        .space(
            &owner,
            env.private_space("Council", &manager, Some(&member)),
        )
        .await;

    let unseen = env.ws.delete_space(&env.caller(&outsider), space_id).await;
    assert!(
        matches!(unseen, Err(WorkspaceError::NotFound)),
        "a non-viewer must not learn the Space exists, got {unseen:?}"
    );
    let viewer = env.ws.delete_space(&env.caller(&member), space_id).await;
    assert!(
        matches!(viewer, Err(WorkspaceError::PermissionDenied)),
        "a plain member cannot delete, got {viewer:?}"
    );

    // An editor of a company Space is still not its manager.
    let plain = env.person(OrgRole::Member, "Plain").await;
    let open_id = env
        .space(
            &owner,
            CreateSpace {
                default_access: Some(DefaultAccess::Edit),
                ..env.company_space("Open")
            },
        )
        .await;
    let editor = env.ws.delete_space(&env.caller(&plain), open_id).await;
    assert!(
        matches!(editor, Err(WorkspaceError::PermissionDenied)),
        "an editor cannot delete, got {editor:?}"
    );

    assert!(space_exists(&env.db.pool, space_id).await);
    assert!(space_exists(&env.db.pool, open_id).await);
    assert_eq!(
        audit_count(&env.db.pool, "workspace.space_deleted", space_id).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_guest_who_can_view_still_cannot_delete() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let guest = env.person(OrgRole::Guest, "Guest").await;
    let space_id = env
        .space(&owner, env.private_space("Council", &manager, None))
        .await;
    // A direct guest viewer tuple: the guest sees the Space but manages nothing.
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
         VALUES ($1, $2, 'space', $3, 'viewer', 'guest', $4, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(env.org)
    .bind(space_id)
    .bind(guest.id)
    .execute(&env.db.pool)
    .await
    .unwrap();

    let refused = env.ws.delete_space(&env.caller(&guest), space_id).await;
    assert!(
        matches!(refused, Err(WorkspaceError::PermissionDenied)),
        "a guest viewer cannot delete, got {refused:?}"
    );
    assert!(space_exists(&env.db.pool, space_id).await);
    env.finish().await;
}

#[tokio::test]
async fn a_team_default_space_refuses_until_the_flag_clears() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let space_id = env.space(&owner, env.company_space("Default Room")).await;
    sqlx::query("UPDATE workspace_spaces SET is_team_default = true WHERE id = $1")
        .bind(space_id)
        .execute(&env.db.pool)
        .await
        .unwrap();
    let shown = env
        .ws
        .get_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert!(shown.is_team_default, "the flag is exposed on the read");

    let refused = env.ws.delete_space(&env.caller(&owner), space_id).await;
    assert!(
        matches!(refused, Err(WorkspaceError::SpaceTeamDefault)),
        "a team default cannot be deleted, got {refused:?}"
    );
    assert!(space_exists(&env.db.pool, space_id).await);

    sqlx::query("UPDATE workspace_spaces SET is_team_default = false WHERE id = $1")
        .bind(space_id)
        .execute(&env.db.pool)
        .await
        .unwrap();
    env.ws
        .delete_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert_deleted(&env, space_id).await;
    env.finish().await;
}

#[tokio::test]
async fn a_space_named_as_a_team_default_refuses_until_unlinked() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let space_id = env.space(&owner, env.company_space("Linked Room")).await;
    let team_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO teams (id, org_id, handle, name, lead_id, default_space_id) \
         VALUES ($1, $2, 'linked', 'Linked Team', $3, $4)",
    )
    .bind(team_id)
    .bind(env.org)
    .bind(owner.id)
    .bind(space_id)
    .execute(&env.db.pool)
    .await
    .unwrap();

    // The stored flag stays false here: reads must still report the team default from
    // the link alone, exactly as the delete refusal below judges it.
    let shown = env
        .ws
        .get_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert!(shown.is_team_default, "a linked team default reads as one");
    let listed = env
        .ws
        .list_spaces(&env.caller(&owner), None, None, None)
        .await
        .unwrap();
    assert!(
        listed
            .data
            .iter()
            .find(|s| s.id == space_id)
            .is_some_and(|s| s.is_team_default),
        "the list reports the linked team default too"
    );

    let refused = env.ws.delete_space(&env.caller(&owner), space_id).await;
    assert!(
        matches!(refused, Err(WorkspaceError::SpaceTeamDefault)),
        "a linked team default cannot be deleted, got {refused:?}"
    );
    assert!(space_exists(&env.db.pool, space_id).await);

    sqlx::query("UPDATE teams SET default_space_id = NULL WHERE id = $1")
        .bind(team_id)
        .execute(&env.db.pool)
        .await
        .unwrap();
    let unlinked = env
        .ws
        .get_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert!(!unlinked.is_team_default, "unlinking clears the read too");
    let unlinked_list = env
        .ws
        .list_spaces(&env.caller(&owner), None, None, None)
        .await
        .unwrap();
    assert!(
        unlinked_list
            .data
            .iter()
            .find(|s| s.id == space_id)
            .is_some_and(|s| !s.is_team_default),
        "the list stops reporting the team default too"
    );
    env.ws
        .delete_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert_deleted(&env, space_id).await;
    env.finish().await;
}

#[tokio::test]
async fn a_space_with_a_live_asset_refuses_to_delete() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let space_id = env.space(&owner, env.company_space("Busy Room")).await;
    env.ws
        .create_asset(
            &env.caller(&owner),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Kept".to_owned(),
                space_id: Some(space_id),
            },
        )
        .await
        .unwrap();

    let refused = env.ws.delete_space(&env.caller(&owner), space_id).await;
    assert!(
        matches!(refused, Err(WorkspaceError::SpaceNotEmpty)),
        "a Space holding files cannot be deleted, got {refused:?}"
    );
    assert!(space_exists(&env.db.pool, space_id).await);
    env.finish().await;
}

#[tokio::test]
async fn a_space_with_only_a_trashed_asset_refuses_until_it_is_purged() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let space_id = env.space(&owner, env.company_space("Trashed Room")).await;
    let asset = env
        .ws
        .create_asset(
            &env.caller(&owner),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Trashed".to_owned(),
                space_id: Some(space_id),
            },
        )
        .await
        .unwrap();
    env.ws
        .trash_asset(&env.caller(&owner), asset.id)
        .await
        .unwrap();

    let refused = env.ws.delete_space(&env.caller(&owner), space_id).await;
    assert!(
        matches!(refused, Err(WorkspaceError::SpaceNotEmpty)),
        "Trash still counts as contents, got {refused:?}"
    );
    assert!(space_exists(&env.db.pool, space_id).await);

    env.ws
        .purge_asset(&env.caller(&owner), asset.id)
        .await
        .unwrap();
    env.ws
        .delete_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert_deleted(&env, space_id).await;
    env.finish().await;
}

#[tokio::test]
async fn a_legally_held_space_refuses_to_delete() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let space_id = env.space(&owner, env.company_space("Held Room")).await;
    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(HoldingGuard(Arc::new(HashSet::from([space_id])))))
        .build()
        .unwrap();
    let held_ws = env.service_with(hooks);

    let refused = held_ws.delete_space(&env.caller(&owner), space_id).await;
    assert!(
        matches!(refused, Err(WorkspaceError::SpaceLegalHold)),
        "a held Space cannot be deleted, got {refused:?}"
    );
    assert!(space_exists(&env.db.pool, space_id).await);
    assert_eq!(
        audit_count(&env.db.pool, "workspace.space_deleted", space_id).await,
        0
    );

    // With no hold registered the same delete succeeds.
    env.ws
        .delete_space(&env.caller(&owner), space_id)
        .await
        .unwrap();
    assert_deleted(&env, space_id).await;
    env.finish().await;
}

/// Locks the Space row the way other Space mutations do, in a transaction released
/// only when the staged interleaving is complete.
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
        if waiting >= 1 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "delete never blocked on the Space lock"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Demotes or removes the manager directly: the service removal would itself queue
/// on the held Space lock.
async fn apply_removal(pool: &PgPool, org: Uuid, space_id: Uuid, user: Uuid, demote: bool) {
    let mut tx = pool.begin().await.unwrap();
    if demote {
        sqlx::query(
            "UPDATE workspace_space_members SET role = 'member', updated_at = now() \
             WHERE org_id = $1 AND space_id = $2 AND user_id = $3",
        )
        .bind(org)
        .bind(space_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "DELETE FROM permission_tuples \
             WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 AND relation = 'manager' \
               AND subject_type = 'user' AND subject_id = $3",
        )
        .bind(org)
        .bind(space_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
             VALUES ($1, $2, 'space', $3, 'member', 'user', $4, NULL) ON CONFLICT DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(space_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    } else {
        sqlx::query(
            "DELETE FROM workspace_space_members WHERE org_id = $1 AND space_id = $2 AND user_id = $3",
        )
        .bind(org)
        .bind(space_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "DELETE FROM permission_tuples \
             WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
               AND subject_type = 'user' AND subject_id = $3",
        )
        .bind(org)
        .bind(space_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn a_manager_demoted_while_waiting_for_the_lock_cannot_delete() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let space_id = env
        .space(&owner, env.private_space("Council", &manager, None))
        .await;
    let manager_caller = env.caller(&manager);
    let ws = env.service_with(WorkspaceHooks::default());
    let pool = env.db.pool.clone();

    let holder = hold_space_lock(&pool, env.org, space_id).await;
    let task = tokio::spawn(async move { ws.delete_space(&manager_caller, space_id).await });
    wait_until_blocked(&pool).await;
    apply_removal(&pool, env.org, space_id, manager.id, true).await;
    holder.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged delete finished")
        .expect("the staged delete task panicked");

    assert!(
        matches!(result, Err(WorkspaceError::PermissionDenied)),
        "a demoted manager cannot delete, got {result:?}"
    );
    assert!(
        space_exists(&pool, space_id).await,
        "the Space stays intact"
    );
    assert_eq!(
        audit_count(&pool, "workspace.space_deleted", space_id).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn a_manager_removed_while_waiting_for_the_lock_gets_not_found() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let manager = env.person(OrgRole::Member, "Manager").await;
    let space_id = env
        .space(&owner, env.private_space("Council", &manager, None))
        .await;
    let manager_caller = env.caller(&manager);
    let ws = env.service_with(WorkspaceHooks::default());
    let pool = env.db.pool.clone();

    let holder = hold_space_lock(&pool, env.org, space_id).await;
    let task = tokio::spawn(async move { ws.delete_space(&manager_caller, space_id).await });
    wait_until_blocked(&pool).await;
    apply_removal(&pool, env.org, space_id, manager.id, false).await;
    holder.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged delete finished")
        .expect("the staged delete task panicked");

    assert!(
        matches!(result, Err(WorkspaceError::NotFound)),
        "a removed manager cannot view the Space, got {result:?}"
    );
    assert!(
        space_exists(&pool, space_id).await,
        "the Space stays intact"
    );
    assert_eq!(
        audit_count(&pool, "workspace.space_deleted", space_id).await,
        0
    );
    env.finish().await;
}

#[tokio::test]
async fn an_asset_created_while_delete_waits_blocks_the_delete() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner, "Owner").await;
    let space_id = env.space(&owner, env.company_space("Race Room")).await;
    let owner_caller = env.caller(&owner);
    let ws = env.service_with(WorkspaceHooks::default());
    let pool = env.db.pool.clone();

    // Asset creation holds FOR SHARE on the Space row; the delete's FOR UPDATE waits
    // behind it, so the inserted asset is visible when the delete judges emptiness.
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR SHARE")
        .bind(env.org)
        .bind(space_id)
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let task = tokio::spawn(async move { ws.delete_space(&owner_caller, space_id).await });
    wait_until_blocked(&pool).await;
    let asset_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) \
         VALUES ($1, $2, 'doc', 'Racing file', $3, $4)",
    )
    .bind(asset_id)
    .bind(env.org)
    .bind(owner.id)
    .bind(space_id)
    .execute(&mut *holder)
    .await
    .unwrap();
    holder.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the staged delete finished")
        .expect("the staged delete task panicked");

    assert!(
        matches!(result, Err(WorkspaceError::SpaceNotEmpty)),
        "the racing asset makes the Space non-empty, got {result:?}"
    );
    assert!(
        space_exists(&pool, space_id).await,
        "the Space stays intact"
    );
    let kept: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE id = $1 AND space_id = $2")
            .bind(asset_id)
            .bind(space_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(kept, 1, "the racing file stays in the Space");
    assert_eq!(
        audit_count(&pool, "workspace.space_deleted", space_id).await,
        0
    );
    env.finish().await;
}
