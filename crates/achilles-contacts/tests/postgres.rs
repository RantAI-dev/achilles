#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `achilles-contacts` (`--features pg-tests`).

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "postgres/idempotency.rs"]
mod idempotency;

#[path = "postgres/lead_lock.rs"]
mod lead_lock;

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_contacts::Caller;
use achilles_contacts::teams::TeamService;
use achilles_perm::{PermissionService, PgPermissionService};
use sqlx::PgPool;
use uuid::Uuid;

struct People {
    org_id: Uuid,
    owner: Caller,
    admin: Caller,
    lead: Caller,
    member_a: Caller,
    member_b: Caller,
    guest: Caller,
}

async fn member(pool: &PgPool, org_id: Uuid, role: &str) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(format!("Member {}", &user_id.simple().to_string()[20..]))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    let role = match role {
        "owner" => OrgRole::Owner,
        "admin" => OrgRole::Admin,
        "guest" => OrgRole::Guest,
        _ => OrgRole::Member,
    };
    Caller {
        user_id,
        org_id,
        role,
        request_id: None,
    }
}

async fn setup_people(pool: &PgPool) -> People {
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Contacts Test Org')")
        .bind(org_id)
        .execute(pool)
        .await
        .unwrap();
    People {
        org_id,
        owner: member(pool, org_id, "owner").await,
        admin: member(pool, org_id, "admin").await,
        lead: member(pool, org_id, "member").await,
        member_a: member(pool, org_id, "member").await,
        member_b: member(pool, org_id, "member").await,
        guest: member(pool, org_id, "guest").await,
    }
}

fn team_svc(pool: &PgPool) -> TeamService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    TeamService::new(pool.clone(), perm)
}
