#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The changed grant listener of `WorkspaceService` against PostgreSQL: it hears a new, raised or
//! lowered direct grant, and neither the same role saved again nor a refused write. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::assets::sharing::{CreateGrant, GrantTarget};
use achilles_workspace::assets::{AssetGrant, CreateAssetInput};
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use uuid::Uuid;

/// A member of `org` with a primary email, so a grant can name them.
async fn person(db: &TestDb, org: Uuid, role: OrgRole, name: &str) -> (WorkspaceCaller, String) {
    let id = Uuid::now_v7();
    let email = format!("{}@grant-listener.test", id.simple());
    let role_text = match role {
        OrgRole::Owner => "owner",
        _ => "member",
    };
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, 'test-hash', 'active')",
    )
    .bind(id)
    .bind(name)
    .execute(&db.pool)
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
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(id)
        .bind(role_text)
        .execute(&db.pool)
        .await
        .unwrap();
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let tuples = org_role_tuples(org, id, role).unwrap();
    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let caller = WorkspaceCaller {
        user_id: id,
        org_id: org,
        role,
        request_id: None,
    };
    (caller, email)
}

#[tokio::test]
async fn only_a_role_that_changed_reaches_the_listener() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Grant Listener Org')")
        .bind(org)
        .execute(&db.pool)
        .await
        .unwrap();
    let (owner, _) = person(&db, org, OrgRole::Owner, "Nadia Rahman").await;
    let (member, email) = person(&db, org, OrgRole::Member, "Bima Prasetyo").await;

    let heard: Arc<Mutex<Vec<(Uuid, AssetGrant)>>> = Arc::default();
    let seen = Arc::clone(&heard);
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
    let ws = WorkspaceService::new(db.pool.clone(), perm, WorkspaceHooks::default())
        .with_changed_grant_listener(Arc::new(move |asset_id, grant| {
            seen.lock().unwrap().push((asset_id, grant.clone()));
        }));
    let asset_id = ws
        .create_asset(
            &owner,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Q3 rollout plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    let take = || std::mem::take(&mut *heard.lock().unwrap());
    let grant_to = |role| CreateGrant {
        target: GrantTarget::Email(email.clone()),
        role,
        notify: false,
    };

    let new = ws
        .create_grant(&owner, asset_id, grant_to(AssetRole::Viewer))
        .await
        .unwrap()
        .grant;
    assert_eq!(take(), vec![(asset_id, new.clone())]);

    ws.create_grant(&owner, asset_id, grant_to(AssetRole::Viewer))
        .await
        .unwrap();
    ws.update_grant(&owner, asset_id, new.id, AssetRole::Viewer)
        .await
        .unwrap();
    assert_eq!(take(), vec![], "the same role again");

    let raised = ws
        .create_grant(&owner, asset_id, grant_to(AssetRole::Editor))
        .await
        .unwrap()
        .grant;
    assert_eq!(take(), vec![(asset_id, raised)]);
    let lowered = ws
        .update_grant(&owner, asset_id, new.id, AssetRole::Viewer)
        .await
        .unwrap();
    assert_eq!(take(), vec![(asset_id, lowered)]);
    let raised = ws
        .update_grant(&owner, asset_id, new.id, AssetRole::Commenter)
        .await
        .unwrap();
    assert_eq!(take(), vec![(asset_id, raised)]);
    let lowered = ws
        .create_grant(&owner, asset_id, grant_to(AssetRole::Viewer))
        .await
        .unwrap()
        .grant;
    assert_eq!(take(), vec![(asset_id, lowered)]);

    // A viewer may not share, so neither write happens.
    let refused = ws
        .create_grant(&member, asset_id, grant_to(AssetRole::Editor))
        .await;
    assert!(matches!(refused, Err(WorkspaceError::PermissionDenied)));
    let refused = ws
        .update_grant(&member, asset_id, new.id, AssetRole::Editor)
        .await;
    assert!(matches!(refused, Err(WorkspaceError::PermissionDenied)));
    assert_eq!(take(), vec![], "a refused write");

    db.finish().await;
}
