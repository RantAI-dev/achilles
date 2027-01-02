#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Permanent Trash purge through HTTP against an in-process router whose hooks are the boot
//! hooks from `achilles_server::storage_boot`: the DELETE and Empty Trash routes, their
//! permission lines, the legal-hold answer, and the cross-crate quota and CRDT purge wiring.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::workspace_hooks::{
    AssetPurgeHook, BoxFuture, HookActor, LegalHoldGuard, StorageHookError,
};
use achilles_crdt::CrdtPurgeHook;
use achilles_notify::{
    NotificationEvent, NotificationPublisher, NotificationRegistry, NotificationSource,
};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::storage_boot;
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::assets::purge::{PurgeOutcome, PurgeReason, purge_committed};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::hooks::AssetCreateRefusal;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::storage::PgUploadReservationReleaser;
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use pg::TestDb;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";

struct OkProbe;
impl ReadinessProbe for OkProbe {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
}

struct InactiveSessions;
impl SessionCheck for InactiveSessions {
    fn session_by_id(
        &self,
        _session_id: Uuid,
    ) -> achilles_realtime::BoxFuture<'_, Result<achilles_auth::SessionContext, SessionCheckError>>
    {
        Box::pin(async { Err(SessionCheckError::Inactive) })
    }
}

struct EmptyVisibility;
impl PresenceVisibility for EmptyVisibility {
    fn visible<'a>(
        &'a self,
        _viewer: &'a achilles_auth::SessionContext,
        _targets: &'a [Uuid],
    ) -> achilles_realtime::BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(HashSet::new()) })
    }
}

struct NoopPublisher;
impl NotificationPublisher for NoopPublisher {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, _event: NotificationEvent) {}
}

struct NoopSource;
impl NotificationSource for NoopSource {
    fn key(&self) -> &'static str {
        "noop"
    }
    fn event_types(&self) -> &'static [&'static str] {
        &[]
    }
    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _event: &'a achilles_notify::SourceEvent<'a>,
    ) -> achilles_notify::BoxFuture<
        'a,
        Result<Vec<achilles_notify::SourceAction>, achilles_notify::SourceError>,
    > {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn visible<'a>(
        &'a self,
        _viewer: &'a achilles_notify::Viewer,
        targets: &'a [achilles_notify::TargetRef],
    ) -> achilles_notify::BoxFuture<'a, Result<Vec<bool>, achilles_notify::SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}

fn build_router_for_test(
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    hooks: WorkspaceHooks,
) -> Router {
    let capabilities: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
    let auth = AuthState::new(
        auth_svc,
        WebConfig {
            cors_allowed_origins: Vec::new(),
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        },
        false,
        Duration::from_secs(3600),
    )
    .with_capabilities(capabilities);
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let org =
        OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm)).with_workspace_hooks(hooks);
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let gateway = Gateway::new(
        GatewaySettings::default(),
        Arc::clone(&tickets),
        Arc::new(InactiveSessions),
        Arc::new(EmptyVisibility),
        Arc::new(BroadcastBus::new(16)),
    );
    let ws = WsState::new(auth.clone(), gateway, tickets, Vec::new());
    let chat = ChatState::new(
        auth.clone(),
        pool.clone(),
        Arc::clone(&perm),
        Arc::new(Notify::new()),
        None,
    );
    let registry = Arc::new(
        NotificationRegistry::new()
            .register(Arc::new(NoopSource))
            .unwrap(),
    );
    let notifications = NotificationsState::new(
        auth.clone(),
        pool.clone(),
        registry,
        Arc::new(NoopPublisher),
    );
    build_app_for_env(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
        ws,
        chat,
        notifications,
        AppEnv::Test,
        None,
    )
}

fn auth_service_for(pool: &PgPool) -> Arc<AuthService> {
    Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ))
}

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

/// An organization with one signed-in owner: `(org, owner user, cookie)`.
async fn owner_session(pool: &PgPool, auth: &AuthService) -> (Uuid, Uuid, String) {
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        auth,
        OrgCreation::Bootstrap,
        Uuid::now_v7(),
        "Acme",
        Uuid::now_v7(),
        "owner@acme.test",
        "Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
    let session = auth
        .accept_invite(&token, PASSWORD, None, &client())
        .await
        .unwrap();
    (
        session.me.organization.id,
        session.me.user.id,
        format!("achilles_session={}", session.token),
    )
}

/// Invites one member and opens their session: `(user, cookie)`.
async fn invite_member(
    pool: &PgPool,
    auth: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
) -> (Uuid, String) {
    let mut tx = pool.begin().await.unwrap();
    let prepared = auth
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: email.to_owned(),
                display_name: email.to_owned(),
                role: OrgRole::Member,
                invited_by: Some(invited_by),
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let token = prepared.link.rsplit_once("/invite/").unwrap().1;
    let session = auth
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .unwrap();
    (
        prepared.user_id,
        format!("achilles_session={}", session.token),
    )
}

async fn request(
    app: &Router,
    cookie: &str,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::COOKIE, cookie)
        .header(header::ORIGIN, WEB_ORIGIN);
    let body = match body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    let res = app
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

fn service(pool: PgPool, hooks: WorkspaceHooks) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    WorkspaceService::new(pool, perm, hooks)
}

fn plain_hooks() -> WorkspaceHooks {
    WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap()
}

fn boot_hooks() -> WorkspaceHooks {
    let contributors = storage_boot::quota_contributors();
    storage_boot::workspace_hooks(1_000_000, &contributors).unwrap()
}

fn owner_caller(user: Uuid, org_id: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    }
}

async fn ready_blob(pool: &PgPool, org_id: Uuid, by: Uuid, size: i64) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/jpeg', 'file.bin', $5, 'ready', $6, \
          'image/jpeg', now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org_id)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(by)
    .bind(format!("blobs/{org_id}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn reservation(pool: &PgPool, org_id: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org_id)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org_id)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

/// One Drive file of `owner` with a reserved ready blob attached, in My Drive or a Space.
async fn attached_file(
    pool: &PgPool,
    svc: &WorkspaceService,
    org_id: Uuid,
    owner: Uuid,
    size: i64,
    space_id: Option<Uuid>,
) -> Uuid {
    let who = WorkspaceCaller {
        user_id: owner,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    };
    let blob = ready_blob(pool, org_id, owner, size).await;
    reservation(pool, org_id, blob, size).await;
    svc.attach_file(&who, blob, None, space_id)
        .await
        .unwrap()
        .id
}

/// A doc's CRDT rows (snapshot, head, one update, one blob pin) by plain SQL, as compaction
/// leaves them. Returns `(snapshot_id, pinned_blob)`.
async fn crdt_rows(pool: &PgPool, org_id: Uuid, doc: Uuid, owner: Uuid) -> (Uuid, Uuid) {
    let snapshot = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_snapshots \
         (id, org_id, asset_id, generation, compacted_seq, kind, size_bytes, sha256, \
          compression, storage_backend) \
         VALUES ($1, $2, $3, 1, 1, 'checkpoint', 600, $4, 'zstd', 'pg')",
    )
    .bind(snapshot)
    .bind(org_id)
    .bind(doc)
    .bind(vec![3_u8; 32])
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_heads \
         (id, org_id, asset_id, generation, last_seq, compacted_seq, current_snapshot_id) \
         VALUES ($1, $2, $3, 1, 1, 1, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(doc)
    .bind(snapshot)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
         VALUES ($1, $2, $3, 1, 1, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(doc)
    .bind(vec![1_u8])
    .execute(pool)
    .await
    .unwrap();
    let pinned = ready_blob(pool, org_id, owner, 300).await;
    sqlx::query(
        "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(doc)
    .bind(snapshot)
    .bind(pinned)
    .execute(pool)
    .await
    .unwrap();
    (snapshot, pinned)
}

/// A legal-hold guard holding exactly the given assets.
struct HoldingGuard(HashSet<Uuid>);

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

async fn trash_over_http(app: &Router, cookie: &str, asset: Uuid) -> (StatusCode, Value) {
    request(
        app,
        cookie,
        "POST",
        &format!("/v1/workspace/assets/{asset}/trash"),
        None,
    )
    .await
}

async fn delete_over_http(app: &Router, cookie: &str, asset: Uuid) -> (StatusCode, Value) {
    request(
        app,
        cookie,
        "DELETE",
        &format!("/v1/workspace/assets/{asset}"),
        None,
    )
    .await
}

#[tokio::test]
async fn delete_route_follows_owner_or_space_manager() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (org_id, owner, owner_cookie) = owner_session(&pool, &auth).await;
    let (manager, manager_cookie) =
        invite_member(&pool, &auth, org_id, owner, "manager@acme.test").await;
    let (_editor, editor_cookie) =
        invite_member(&pool, &auth, org_id, owner, "editor@acme.test").await;
    let (viewer, viewer_cookie) =
        invite_member(&pool, &auth, org_id, owner, "viewer@acme.test").await;
    let (_outsider, outsider_cookie) =
        invite_member(&pool, &auth, org_id, owner, "outsider@acme.test").await;
    let app = build_router_for_test(pool.clone(), Arc::clone(&auth), boot_hooks());
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    let company = svc
        .create_space(
            &me,
            CreateSpace {
                name: "Rules".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::View),
                team_id: None,
                icon: None,
                manager_ids: vec![manager, owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let shared = attached_file(&pool, &svc, org_id, owner, 50, Some(company.id)).await;
    svc.create_grant(
        &me,
        shared,
        achilles_workspace::assets::CreateGrant {
            target: achilles_workspace::assets::GrantTarget::Email("editor@acme.test".to_owned()),
            role: AssetRole::Editor,
            notify: false,
        },
    )
    .await
    .unwrap();
    let (status, body) = trash_over_http(&app, &owner_cookie, shared).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for (who, cookie) in [("editor", &editor_cookie), ("viewer", &viewer_cookie)] {
        let (status, body) = delete_over_http(&app, cookie, shared).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who}: {body}");
        assert_eq!(body["error"]["code"], "permission_denied", "{who}");
    }
    let (status, body) = delete_over_http(&app, &manager_cookie, shared).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");

    // A private Space the outsider cannot view reads as absent.
    let private = svc
        .create_space(
            &me,
            CreateSpace {
                name: "Closed".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: None,
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![viewer],
            },
        )
        .await
        .unwrap();
    let closed = attached_file(&pool, &svc, org_id, owner, 50, Some(private.id)).await;
    let (status, body) = trash_over_http(&app, &owner_cookie, closed).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = delete_over_http(&app, &outsider_cookie, closed).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"]["code"], "not_found");
    let (status, body) = delete_over_http(&app, &viewer_cookie, closed).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"]["code"], "permission_denied");
    let (status, body) = delete_over_http(&app, &owner_cookie, closed).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");

    // A live asset answers 409 conflict; an owner-purged My Drive asset answers 204.
    let (status, body) = request(
        &app,
        &owner_cookie,
        "POST",
        "/v1/workspace/assets",
        Some(json!({ "kind": "base", "title": "Live" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let live = body["id"].as_str().unwrap().to_owned();
    let (status, body) =
        delete_over_http(&app, &owner_cookie, Uuid::parse_str(&live).unwrap()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "conflict");

    let (status, body) = request(
        &app,
        &owner_cookie,
        "POST",
        "/v1/workspace/assets",
        Some(json!({ "kind": "base", "title": "Mine" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let mine = Uuid::parse_str(body["id"].as_str().unwrap()).unwrap();
    let (status, body) = trash_over_http(&app, &owner_cookie, mine).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = delete_over_http(&app, &owner_cookie, mine).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let (status, body) = request(
        &app,
        &owner_cookie,
        "GET",
        &format!("/v1/workspace/assets/{mine}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");

    let purged: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.asset_purged'",
    )
    .bind(org_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(purged, 3);
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_route_counts_only_callers_trash_and_audits() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (org_id, owner, owner_cookie) = owner_session(&pool, &auth).await;
    let (_other, other_cookie) =
        invite_member(&pool, &auth, org_id, owner, "other@acme.test").await;
    let app = build_router_for_test(pool.clone(), Arc::clone(&auth), boot_hooks());

    for title in ["One", "Two"] {
        let (status, body) = request(
            &app,
            &owner_cookie,
            "POST",
            "/v1/workspace/assets",
            Some(json!({ "kind": "base", "title": title })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let id = Uuid::parse_str(body["id"].as_str().unwrap()).unwrap();
        let (status, body) = trash_over_http(&app, &owner_cookie, id).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, body) = request(
        &app,
        &other_cookie,
        "POST",
        "/v1/workspace/assets",
        Some(json!({ "kind": "base", "title": "Theirs" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let theirs = Uuid::parse_str(body["id"].as_str().unwrap()).unwrap();
    let (status, body) = trash_over_http(&app, &other_cookie, theirs).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = request(
        &app,
        &owner_cookie,
        "POST",
        "/v1/workspace/trash/empty",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["purgedCount"], 2, "{body}");
    assert_eq!(body["skippedHeldCount"], 0, "{body}");
    assert_eq!(body["skippedRefusedCount"], 0, "{body}");
    assert_eq!(body["hasMore"], false, "{body}");

    let (status, body) = request(
        &app,
        &other_cookie,
        "GET",
        &format!("/v1/workspace/assets/{theirs}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["trashedAt"].is_string(), "{body}");

    let (status, body) = request(
        &app,
        &owner_cookie,
        "POST",
        "/v1/workspace/trash/empty",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["purgedCount"], 0, "{body}");
    assert_eq!(body["hasMore"], false, "{body}");

    let emptied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.trash_emptied'",
    )
    .bind(org_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(emptied, 2);
    let purged: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.asset_purged'",
    )
    .bind(org_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(purged, 2);
    db.finish().await;
}

#[tokio::test]
async fn delete_route_answers_asset_legal_hold_for_a_held_asset() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (org_id, owner, owner_cookie) = owner_session(&pool, &auth).await;
    let svc = service(pool.clone(), plain_hooks());
    let held = attached_file(&pool, &svc, org_id, owner, 10, None).await;
    svc.trash_asset(&owner_caller(owner, org_id), held)
        .await
        .unwrap();

    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(HoldingGuard(HashSet::from([held]))))
        .with_purge_hook(Arc::new(CrdtPurgeHook))
        .build()
        .unwrap();
    let app = build_router_for_test(pool.clone(), Arc::clone(&auth), hooks);
    let (status, body) = delete_over_http(&app, &owner_cookie, held).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "asset_legal_hold", "{body}");
    let (status, body) = request(
        &app,
        &owner_cookie,
        "GET",
        &format!("/v1/workspace/assets/{held}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["trashedAt"].is_string(), "{body}");
    db.finish().await;
}

#[tokio::test]
async fn crdt_bytes_count_toward_org_quota_at_attach() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (org_id, owner, _cookie) = owner_session(&pool, &auth).await;
    let contributors = storage_boot::quota_contributors();
    let hooks = storage_boot::workspace_hooks_for_test(1000, &contributors).unwrap();
    let svc = service(pool.clone(), hooks);
    let me = owner_caller(owner, org_id);

    let doc = svc
        .create_asset(
            &me,
            CreateAssetInput {
                kind: achilles_core::asset_kind::AssetKind::Doc,
                title: "Spec".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    // Control: a 200-byte attach fits the 1000-byte limit on ledger bytes alone.
    let control = ready_blob(&pool, org_id, owner, 200).await;
    svc.attach_file(&me, control, None, None).await.unwrap();
    // CRDT snapshot (600) and pinned blob (300) bytes now count: used is 200 + 900.
    crdt_rows(&pool, org_id, doc, owner).await;
    let mut conn = pool.acquire().await.unwrap();
    let contributor_bytes = contributors[0].used_bytes(&mut conn, org_id).await.unwrap();
    assert_eq!(contributor_bytes, 900);
    drop(conn);

    let refused = ready_blob(&pool, org_id, owner, 200).await;
    let err = svc.attach_file(&me, refused, None, None).await.unwrap_err();
    assert!(
        matches!(
            err,
            WorkspaceError::CreateRefused(AssetCreateRefusal::StorageLimitReached)
        ),
        "{err:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn boot_purge_hook_removes_crdt_rows_and_schedules_reclaim_for_the_pinned_blob() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (org_id, owner, _cookie) = owner_session(&pool, &auth).await;
    let contributors = storage_boot::quota_contributors();
    let hooks = storage_boot::workspace_hooks_for_test(1_000_000, &contributors).unwrap();
    let svc = service(pool.clone(), hooks.clone());
    let me = owner_caller(owner, org_id);

    let doc = svc
        .create_asset(
            &me,
            CreateAssetInput {
                kind: achilles_core::asset_kind::AssetKind::Doc,
                title: "Spec".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    let (_snapshot, pinned) = crdt_rows(&pool, org_id, doc, owner).await;
    svc.trash_asset(&me, doc).await.unwrap();

    let outcome = purge_committed(
        &pool,
        &hooks,
        org_id,
        doc,
        &HookActor::system(),
        PurgeReason::Expired,
    )
    .await
    .unwrap();
    assert_eq!(outcome, PurgeOutcome::Purged { freed_bytes: 0 });
    for table in [
        "crdt_heads",
        "crdt_updates",
        "crdt_snapshots",
        "crdt_snapshot_blob_pins",
    ] {
        let left: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM {table} WHERE org_id = $1 AND asset_id = $2"
        )))
        .bind(org_id)
        .bind(doc)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(left, 0, "{table}");
    }
    let jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(org_id)
    .bind(pinned.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(jobs, 1);
    db.finish().await;
}

/// Fails the purge of one asset, as a hook whose transaction must roll back.
struct FailingHook(Uuid);

impl AssetPurgeHook<PgConnection> for FailingHook {
    fn name(&self) -> &'static str {
        "failing"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        asset_id: Uuid,
        _kind: achilles_core::asset_kind::AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            if asset_id == self.0 {
                Err(StorageHookError {
                    hook: "failing",
                    message: "refused".to_owned(),
                    is_retryable: false,
                })
            } else {
                Ok(())
            }
        })
    }
}

#[tokio::test]
async fn empty_trash_route_continues_past_a_failing_asset() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (org_id, owner, owner_cookie) = owner_session(&pool, &auth).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);

    // Trashed oldest first, so Empty Trash meets newest, middle (failing), oldest.
    let mut assets = Vec::new();
    for title in ["Oldest", "Middle", "Newest"] {
        let view = svc
            .create_asset(
                &me,
                CreateAssetInput {
                    kind: achilles_core::asset_kind::AssetKind::Doc,
                    title: title.to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap();
        svc.trash_asset(&me, view.id).await.unwrap();
        assets.push(view.id);
    }
    let (oldest, middle, newest) = (assets[0], assets[1], assets[2]);

    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(FailingHook(middle)))
        .build()
        .unwrap();
    let app = build_router_for_test(pool.clone(), Arc::clone(&auth), hooks);
    let (status, body) = request(
        &app,
        &owner_cookie,
        "POST",
        "/v1/workspace/trash/empty",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["purgedCount"], 2, "{body}");
    assert_eq!(body["skippedHeldCount"], 0, "{body}");
    assert_eq!(body["failedCount"], 1, "{body}");
    assert_eq!(body["hasMore"], false, "{body}");

    for gone in [oldest, newest] {
        let (status, body) = request(
            &app,
            &owner_cookie,
            "GET",
            &format!("/v1/workspace/assets/{gone}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    }
    let (status, body) = request(
        &app,
        &owner_cookie,
        "GET",
        &format!("/v1/workspace/assets/{middle}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["trashedAt"].is_string(), "{body}");
    let emptied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.trash_emptied'",
    )
    .bind(org_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(emptied, 1);
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_route_refuses_a_garbage_cursor() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (_org_id, _owner, owner_cookie) = owner_session(&pool, &auth).await;
    let app = build_router_for_test(pool.clone(), Arc::clone(&auth), plain_hooks());

    let (status, body) = request(
        &app,
        &owner_cookie,
        "POST",
        "/v1/workspace/trash/empty?cursor=garbage",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request", "{body}");
    db.finish().await;
}

/// The route purges at most 500 assets per call: 501 purgeable trashed assets make the
/// first call stop at its attempt limit with a `nextCursor`, and the second call, resumed
/// from it, reaches the end (`nextCursor` null). Three held assets sit newest, before that
/// cursor: the first call skips them without spending an attempt and they survive both
/// calls, so a second call that dropped the cursor and rescanned from the top would purge
/// the same last asset but report the held rows again in `skippedHeldCount`, where the
/// resumed call reports none.
#[tokio::test]
async fn empty_trash_route_pages_past_its_attempt_limit() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth = auth_service_for(&pool);
    let (org_id, owner, owner_cookie) = owner_session(&pool, &auth).await;
    let held: Vec<Uuid> = (0..3).map(|_| Uuid::now_v7()).collect();
    for id in &held {
        sqlx::query(
            "INSERT INTO workspace_assets \
             (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
             VALUES ($1, $2, 'doc', 'Held', $3, now(), now() + interval '30 days')",
        )
        .bind(id)
        .bind(org_id)
        .bind(owner)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "INSERT INTO workspace_assets \
         (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT gen_random_uuid(), '{org_id}', 'doc', 'Paged', '{owner}', \
                now() - (g * interval '1 minute'), \
                now() - (g * interval '1 minute') + interval '30 days' \
         FROM generate_series(1, 501) AS g"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let hooks = WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .with_legal_hold_guard(Arc::new(HoldingGuard(held.iter().copied().collect())))
        .build()
        .unwrap();
    let app = build_router_for_test(pool.clone(), Arc::clone(&auth), hooks);

    let (status, first) = request(
        &app,
        &owner_cookie,
        "POST",
        "/v1/workspace/trash/empty",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["purgedCount"], 500, "{first}");
    assert_eq!(first["skippedHeldCount"], 3, "{first}");
    assert_eq!(first["skippedRefusedCount"], 0, "{first}");
    assert_eq!(first["hasMore"], true, "{first}");
    let cursor = first["nextCursor"]
        .as_str()
        .expect("a bounded first call returns nextCursor");

    let uri = format!("/v1/workspace/trash/empty?cursor={cursor}");
    let (status, second) = request(&app, &owner_cookie, "POST", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["purgedCount"], 1, "{second}");
    assert_eq!(second["skippedHeldCount"], 0, "{second}");
    assert_eq!(second["skippedRefusedCount"], 0, "{second}");
    assert_eq!(second["hasMore"], false, "{second}");
    assert!(second["nextCursor"].is_null(), "{second}");

    let left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_assets \
         WHERE org_id = $1 AND trashed_at IS NOT NULL",
    )
    .bind(org_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 3, "only the held rows remain in the Trash");
    db.finish().await;
}
