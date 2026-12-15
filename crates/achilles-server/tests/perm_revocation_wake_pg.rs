#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Post-commit outbox wake wiring for tuple-deleting services: each delete
//! path writes `permission.revoked` outbox rows and fires the shared
//! `outbox_wake` after its commit; paths that delete no tuple fire nothing.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_blobs::{
    BlobService, BoxFuture, Caller as BlobCaller, NewBlob, ObjectStore, StoreError, VerifiedObject,
};
use achilles_calendar::PgTeamEventsRemoval;
use achilles_contacts::Caller;
use achilles_contacts::teams::{CreateTeam, TeamService, UpdateTeam};
use achilles_contacts::user_groups::{CreateUserGroup, UserGroupService};
use achilles_core::s3_config::S3Config;
use achilles_perm::PgPermissionService;
use serde_json::Value;
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use pg::TestDb;

struct World {
    pool: PgPool,
    org: Uuid,
    admin: Caller,
    lead: Caller,
    member: Caller,
    extra: Caller,
}

async fn insert_user(pool: &PgPool, org: Uuid, name: &str, role: OrgRole) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, 'hash', 'active')",
    )
    .bind(user_id)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user_id)
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    Caller {
        user_id,
        org_id: org,
        role,
        request_id: None,
    }
}

async fn world(pool: &PgPool) -> World {
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Org')")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    World {
        pool: pool.clone(),
        org,
        admin: insert_user(pool, org, "Admin", OrgRole::Owner).await,
        lead: insert_user(pool, org, "Lead", OrgRole::Member).await,
        member: insert_user(pool, org, "Member", OrgRole::Member).await,
        extra: insert_user(pool, org, "Extra", OrgRole::Member).await,
    }
}

fn team_svc(pool: &PgPool, wake: Arc<Notify>) -> TeamService {
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    TeamService::new(pool.clone(), perm).with_outbox_wake(wake)
}

fn group_svc(pool: &PgPool, wake: Arc<Notify>) -> UserGroupService {
    UserGroupService::new(pool.clone()).with_outbox_wake(wake)
}

/// The `permission.revoked` payloads naming one object, in relation/subject order.
async fn revoked_payloads(
    pool: &PgPool,
    org: Uuid,
    object_type: &str,
    object_id: Uuid,
) -> Vec<Value> {
    sqlx::query_scalar::<_, Value>(
        "SELECT payload FROM outbox_events \
         WHERE org_id = $1 AND event_type = 'permission.revoked' \
           AND payload->>'objectType' = $2 AND payload->>'objectId' = $3 \
         ORDER BY payload->>'relation', payload->>'subjectId'",
    )
    .bind(org)
    .bind(object_type)
    .bind(object_id.to_string())
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn assert_woken(wake: &Arc<Notify>) {
    tokio::time::timeout(Duration::from_secs(5), wake.notified())
        .await
        .expect("outbox_wake must fire after the commit that deleted tuples");
}

async fn assert_not_woken(wake: &Arc<Notify>) {
    let fired = tokio::time::timeout(Duration::from_millis(250), wake.notified())
        .await
        .is_ok();
    assert!(
        !fired,
        "outbox_wake must not fire when no tuple was deleted"
    );
}

async fn make_team(w: &World, svc: &TeamService, members: &[&Caller]) -> Uuid {
    svc.create(
        &w.admin,
        CreateTeam {
            handle: format!("team-{}", Uuid::now_v7().simple()),
            name: "Platform".to_owned(),
            description: String::new(),
            lead_id: w.lead.user_id.to_string(),
            member_ids: members.iter().map(|c| c.user_id.to_string()).collect(),
            auto_space: false,
        },
    )
    .await
    .unwrap()
    .id
}

#[tokio::test]
async fn team_update_lead_change_wakes_and_writes_revoked_row() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let svc = team_svc(&w.pool, Arc::clone(&wake));
    let team_id = make_team(&w, &svc, &[&w.member]).await;

    svc.update(
        &w.admin,
        team_id,
        UpdateTeam {
            lead_id: Some(Some(w.member.user_id.to_string())),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_woken(&wake).await;
    let rows = revoked_payloads(&w.pool, w.org, "team", team_id).await;
    assert_eq!(rows.len(), 1, "payloads: {rows:?}");
    assert_eq!(rows[0]["relation"], "lead");
    assert_eq!(rows[0]["subjectId"], w.lead.user_id.to_string());
    assert_eq!(rows[0]["subjectKind"], "principal");
    assert_eq!(rows[0]["objectType"], "team");
    assert_eq!(rows[0]["orgId"], w.org.to_string());
    db.finish().await;
}

#[tokio::test]
async fn team_update_metadata_only_neither_writes_revoked_row_nor_wakes() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let svc = team_svc(&w.pool, Arc::clone(&wake));
    let team_id = make_team(&w, &svc, &[&w.member]).await;

    svc.update(
        &w.admin,
        team_id,
        UpdateTeam {
            name: Some(Some("Renamed".to_owned())),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_not_woken(&wake).await;
    let rows = revoked_payloads(&w.pool, w.org, "team", team_id).await;
    assert_eq!(rows.len(), 0, "payloads: {rows:?}");
    db.finish().await;
}

#[tokio::test]
async fn team_remove_member_wakes_and_writes_revoked_row() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let svc = team_svc(&w.pool, Arc::clone(&wake));
    let team_id = make_team(&w, &svc, &[&w.member, &w.extra]).await;

    svc.remove_member(&w.admin, team_id, w.member.user_id)
        .await
        .unwrap();

    assert_woken(&wake).await;
    let rows = revoked_payloads(&w.pool, w.org, "team", team_id).await;
    assert_eq!(rows.len(), 1, "payloads: {rows:?}");
    assert_eq!(rows[0]["relation"], "member");
    assert_eq!(rows[0]["subjectId"], w.member.user_id.to_string());
    db.finish().await;
}

#[tokio::test]
async fn team_delete_wakes_and_writes_revoked_rows() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let svc = team_svc(&w.pool, Arc::clone(&wake));
    let team_id = make_team(&w, &svc, &[&w.member]).await;

    svc.delete(&w.admin, team_id, &PgTeamEventsRemoval::new())
        .await
        .unwrap();

    assert_woken(&wake).await;
    // One lead tuple plus one member tuple per roster row (lead and member).
    let rows = revoked_payloads(&w.pool, w.org, "team", team_id).await;
    assert_eq!(rows.len(), 3, "payloads: {rows:?}");
    assert!(
        rows.iter().all(|r| r["objectId"] == team_id.to_string()),
        "payloads: {rows:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn user_group_remove_member_wakes_and_writes_revoked_row() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let svc = group_svc(&w.pool, Arc::clone(&wake));
    let group_id = make_group(&w, &svc, &[&w.member, &w.extra]).await;

    svc.remove_member(&w.admin, group_id, w.member.user_id)
        .await
        .unwrap();

    assert_woken(&wake).await;
    let rows = revoked_payloads(&w.pool, w.org, "group", group_id).await;
    assert_eq!(rows.len(), 1, "payloads: {rows:?}");
    assert_eq!(rows[0]["relation"], "member");
    assert_eq!(rows[0]["subjectId"], w.member.user_id.to_string());
    assert_eq!(rows[0]["objectType"], "group");
    db.finish().await;
}

async fn make_group(w: &World, svc: &UserGroupService, members: &[&Caller]) -> Uuid {
    svc.create(
        &w.admin,
        CreateUserGroup {
            handle: format!("group-{}", Uuid::now_v7().simple()),
            name: "Owners".to_owned(),
            description: String::new(),
            member_ids: members.iter().map(|c| c.user_id.to_string()).collect(),
        },
    )
    .await
    .unwrap()
    .id
}

#[tokio::test]
async fn user_group_delete_with_members_wakes_and_writes_revoked_rows() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let svc = group_svc(&w.pool, Arc::clone(&wake));
    let group_id = make_group(&w, &svc, &[&w.member, &w.extra]).await;

    svc.delete(&w.admin, group_id).await.unwrap();

    assert_woken(&wake).await;
    let rows = revoked_payloads(&w.pool, w.org, "group", group_id).await;
    assert_eq!(rows.len(), 2, "payloads: {rows:?}");
    assert!(
        rows.iter().all(|r| r["relation"] == "member"),
        "payloads: {rows:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn user_group_delete_empty_neither_writes_revoked_row_nor_wakes() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let svc = group_svc(&w.pool, Arc::clone(&wake));
    let group_id = make_group(&w, &svc, &[]).await;

    svc.delete(&w.admin, group_id).await.unwrap();

    assert_not_woken(&wake).await;
    let rows = revoked_payloads(&w.pool, w.org, "group", group_id).await;
    assert_eq!(rows.len(), 0, "payloads: {rows:?}");
    db.finish().await;
}

/// An object store that accepts deletes and answers everything else empty;
/// `cancel_pending` only deletes the staging key, best-effort, after commit.
struct NoopStore;

impl ObjectStore for NoopStore {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(None) })
    }

    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Upstream("unused".to_owned())) })
    }

    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn blob_cancel_pending_wakes_and_writes_revoked_rows() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let wake = Arc::new(Notify::new());
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(w.pool.clone()));
    let cfg = S3Config {
        endpoint: "http://127.0.0.1:9".to_owned(),
        public_endpoint: "https://blobs.example.test".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout: Duration::from_secs(5),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    };
    let svc = BlobService::new(w.pool.clone(), perm, Arc::new(NoopStore), cfg)
        .with_outbox_wake(Arc::clone(&wake));
    let who = BlobCaller {
        org_id: w.org,
        user_id: w.member.user_id,
        is_guest: false,
        request_id: None,
    };
    let created = svc
        .create(
            &who,
            NewBlob {
                filename: "note.txt".to_owned(),
                content_type: "text/plain".to_owned(),
                size_bytes: 4,
                sha256: "a".repeat(64),
            },
        )
        .await
        .unwrap();

    svc.cancel_pending(&who, created.blob.id).await.unwrap();

    assert_woken(&wake).await;
    let rows = revoked_payloads(&w.pool, w.org, "blob", created.blob.id).await;
    assert_eq!(rows.len(), 2, "payloads: {rows:?}");
    assert!(
        rows.iter().all(|r| r["subjectKind"] == "principal"),
        "payloads: {rows:?}"
    );
    let relations: Vec<&str> = rows.iter().filter_map(|r| r["relation"].as_str()).collect();
    assert!(relations.contains(&"owner"), "payloads: {rows:?}");
    assert!(relations.contains(&"viewer"), "payloads: {rows:?}");
    db.finish().await;
}
