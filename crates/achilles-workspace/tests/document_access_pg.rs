#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `WorkspaceService::document_access` against PostgreSQL: the role ladder over direct
//! grants and ownership, and one `None` for no grant, another organization's asset, a
//! trashed asset and a missing asset. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::assets::sharing::{CreateGrant, GrantTarget};
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility, UpdateSpace};
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

struct Env {
    db: TestDb,
    org: Uuid,
    ws: WorkspaceService,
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

struct Person {
    id: Uuid,
    role: OrgRole,
    email: String,
    display_name: String,
}

impl Env {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let org = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Doc Access Org')")
            .bind(org)
            .execute(&db.pool)
            .await
            .unwrap();
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
        let ws = WorkspaceService::new(db.pool.clone(), perm, WorkspaceHooks::default());
        Self { db, org, ws }
    }

    async fn person(&self, org: Uuid, role: OrgRole, display_name: &str) -> Person {
        let id = Uuid::now_v7();
        let email = format!("{}@doc-access.test", id.simple());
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
            .bind(org)
            .bind(id)
            .bind(role_text)
            .execute(&self.db.pool)
            .await
            .unwrap();
        write_org_tuples(&self.db.pool, org, id, role).await;
        Person {
            id,
            role,
            email,
            display_name: display_name.to_owned(),
        }
    }

    fn caller(&self, org: Uuid, person: &Person) -> WorkspaceCaller {
        WorkspaceCaller {
            user_id: person.id,
            org_id: org,
            role: person.role,
            request_id: None,
        }
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

#[tokio::test]
async fn document_access_reports_each_grant_role_owner_and_caller_name() {
    let env = Env::new().await;
    let owner = env.person(env.org, OrgRole::Owner, "Doc Owner").await;
    let owner_caller = env.caller(env.org, &owner);
    let view = env
        .ws
        .create_asset(
            &owner_caller,
            achilles_workspace::assets::CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    let asset_id = view.id;

    let own = env
        .ws
        .document_access(&owner_caller, asset_id)
        .await
        .unwrap()
        .expect("the owner views their asset");
    assert_eq!(own.kind, AssetKind::Doc);
    assert_eq!(own.role, AssetRole::Editor, "an owner is an editor");
    assert_eq!(own.display_name, "Doc Owner");

    for (role, expected) in [
        (AssetRole::Editor, AssetRole::Editor),
        (AssetRole::Commenter, AssetRole::Commenter),
        (AssetRole::Viewer, AssetRole::Viewer),
    ] {
        let member = env
            .person(env.org, OrgRole::Member, &format!("Member {role:?}"))
            .await;
        env.ws
            .create_grant(
                &owner_caller,
                asset_id,
                CreateGrant {
                    target: GrantTarget::Email(member.email.clone()),
                    role,
                    notify: false,
                },
            )
            .await
            .unwrap();
        let access = env
            .ws
            .document_access(&env.caller(env.org, &member), asset_id)
            .await
            .unwrap()
            .expect("a grant views the asset");
        assert_eq!(access.kind, AssetKind::Doc);
        assert_eq!(access.role, expected);
        assert_eq!(access.display_name, member.display_name);
    }
    env.finish().await;
}

#[tokio::test]
async fn document_access_gives_a_guest_the_shared_role_only_on_the_shared_document() {
    let env = Env::new().await;
    let owner = env.person(env.org, OrgRole::Owner, "Doc Owner").await;
    let owner_caller = env.caller(env.org, &owner);
    let shared = env
        .ws
        .create_asset(
            &owner_caller,
            achilles_workspace::assets::CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Shared plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    let unshared = env
        .ws
        .create_asset(
            &owner_caller,
            achilles_workspace::assets::CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Unshared plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();

    let guest = env.person(env.org, OrgRole::Guest, "Guest Reader").await;
    env.ws
        .create_grant(
            &owner_caller,
            shared.id,
            CreateGrant {
                target: GrantTarget::Email(guest.email.clone()),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap();
    let guest_caller = env.caller(env.org, &guest);

    let access = env
        .ws
        .document_access(&guest_caller, shared.id)
        .await
        .unwrap()
        .expect("a guest views the asset explicitly shared with them");
    assert_eq!(access.kind, AssetKind::Doc);
    assert_eq!(access.role, AssetRole::Viewer, "the shared role");
    assert_eq!(access.display_name, "Guest Reader");
    assert_eq!(
        env.ws
            .document_access(&guest_caller, unshared.id)
            .await
            .unwrap(),
        None,
        "a guest gets the same none as no access on an unshared document"
    );
    env.finish().await;
}

#[tokio::test]
async fn document_access_is_none_for_no_grant_other_org_trashed_and_missing() {
    let env = Env::new().await;
    let owner = env.person(env.org, OrgRole::Owner, "Doc Owner").await;
    let owner_caller = env.caller(env.org, &owner);
    let view = env
        .ws
        .create_asset(
            &owner_caller,
            achilles_workspace::assets::CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();

    let stranger = env.person(env.org, OrgRole::Member, "Stranger").await;
    let no_grant = env
        .ws
        .document_access(&env.caller(env.org, &stranger), view.id)
        .await
        .unwrap();
    assert_eq!(no_grant, None, "a member with no grant");

    let other_org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Other Org')")
        .bind(other_org)
        .execute(&env.db.pool)
        .await
        .unwrap();
    let foreign = env.person(other_org, OrgRole::Owner, "Foreign Owner").await;
    let foreign_caller = env.caller(other_org, &foreign);
    let foreign_view = env
        .ws
        .create_asset(
            &foreign_caller,
            achilles_workspace::assets::CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Foreign".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        env.ws
            .document_access(&owner_caller, foreign_view.id)
            .await
            .unwrap(),
        None,
        "another organization's asset"
    );

    let missing = env
        .ws
        .document_access(&owner_caller, Uuid::now_v7())
        .await
        .unwrap();
    assert_eq!(missing, None, "a missing asset");

    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' \
         WHERE id = $1",
    )
    .bind(view.id)
    .execute(&env.db.pool)
    .await
    .unwrap();
    assert_eq!(
        env.ws
            .document_access(&owner_caller, view.id)
            .await
            .unwrap(),
        None,
        "a trashed asset"
    );
    env.finish().await;
}

#[tokio::test]
async fn space_owner_is_not_an_editor_once_the_space_default_access_is_view() {
    let env = Env::new().await;
    let owner = env.person(env.org, OrgRole::Owner, "Space Owner").await;
    let owner_caller = env.caller(env.org, &owner);
    let space = env
        .ws
        .create_space(
            &owner_caller,
            CreateSpace {
                name: "Company Space".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: Vec::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    let member = env.person(env.org, OrgRole::Member, "Space Member").await;
    let member_caller = env.caller(env.org, &member);
    let view = env
        .ws
        .create_asset(
            &member_caller,
            achilles_workspace::assets::CreateAssetInput {
                kind: AssetKind::Doc,
                title: "In Space".to_owned(),
                space_id: Some(space.id),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        env.ws
            .document_access(&member_caller, view.id)
            .await
            .unwrap()
            .expect("the member views their Space asset")
            .role,
        AssetRole::Editor,
        "while the Space default access is Edit, the member edits through the Space"
    );

    env.ws
        .update_space(
            &owner_caller,
            space.id,
            UpdateSpace {
                default_access: Some(DefaultAccess::View),
                ..UpdateSpace::default()
            },
        )
        .await
        .unwrap();

    let access = env
        .ws
        .document_access(&member_caller, view.id)
        .await
        .unwrap()
        .expect("the member still views their Space asset");
    assert_ne!(
        access.role,
        AssetRole::Editor,
        "owning the asset does not make the member an editor in a View Space"
    );
    assert!(
        matches!(access.role, AssetRole::Commenter | AssetRole::Viewer),
        "the permission service gives the owner commenter or viewer, got {:?}",
        access.role
    );
    assert!(
        matches!(
            env.ws
                .rename_asset(&member_caller, view.id, "Renamed".to_owned())
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "the member cannot rename what the Space no longer lets them edit"
    );
    env.finish().await;
}
