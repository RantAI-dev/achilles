#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! W4-2c slice A, Behaviour 9 for a duplicate doc, through HTTP against an in-process router:
//! no `AssetDuplicateHook` for `doc` is registered at boot yet, so the booted server answers
//! `409 conflict` before the quota guard runs. This target registers a no-op doc hook together
//! with `QuotaAssetCreateGuard`, so at the org limit a duplicate is refused with
//! `workspace_storage_limit_reached`, and an expired reservation that fills the quota is pruned
//! and the duplicate then succeeds. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::asset_kind::AssetKind;
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::workspace_hooks::{
    AssetDuplicate, AssetDuplicateHook, BoxFuture, StorageHookError,
};
use achilles_notify::{
    NotificationEvent, NotificationPublisher, NotificationRegistry, NotificationSource,
};
use achilles_perm::PgPermissionService;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::storage::{Contributors, QuotaAssetCreateGuard};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
/// The org's Workspace storage limit handed to `QuotaAssetCreateGuard`.
const LIMIT_BYTES: u64 = 1_000_000;
/// The bytes an expired reservation holds: slack under the limit that only the prune frees.
const EXPIRED_BYTES: i64 = 100_000;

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
    ) -> achilles_realtime::BoxFuture<'a, Result<std::collections::HashSet<Uuid>, VisibilityError>>
    {
        Box::pin(async { Ok(std::collections::HashSet::new()) })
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

/// Does nothing: the duplicate only has to pass the quota guard and create the copy row.
struct NoopDocDuplicateHook;

impl AssetDuplicateHook<PgConnection> for NoopDocDuplicateHook {
    fn name(&self) -> &'static str {
        "test.noop_duplicate"
    }

    fn handles(&self, kind: AssetKind) -> bool {
        matches!(kind, AssetKind::Doc)
    }

    fn duplicate<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _dup: &'a AssetDuplicate,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async { Ok(()) })
    }
}

/// The hooks the booted server registers for the quota, plus the no-op doc duplicate hook.
fn hooks() -> WorkspaceHooks {
    let contributors: Contributors = Arc::from(Vec::new());
    WorkspaceHooks::builder()
        .with_asset_create_guard(Arc::new(QuotaAssetCreateGuard::new(
            LIMIT_BYTES,
            contributors,
        )))
        .with_duplicate_hook(Arc::new(NoopDocDuplicateHook))
        .build()
        .expect("one duplicate hook per kind")
}

fn build_router_for_test(pool: PgPool, auth_svc: Arc<AuthService>) -> Router {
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
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let org =
        OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm)).with_workspace_hooks(hooks());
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

/// An organization with one owner who is signed in. Returns the org id and the session cookie.
async fn owner_session(pool: &PgPool, auth: &AuthService) -> (Uuid, String) {
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    };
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
        .accept_invite(&token, "strong-password-1234", None, &client)
        .await
        .unwrap();
    (
        session.me.organization.id,
        format!("achilles_session={}", session.token),
    )
}

async fn request(app: &Router, cookie: &str, uri: &str, body: Value) -> (StatusCode, Value) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(uri)
                .header(header::COOKIE, cookie)
                .header(header::ORIGIN, WEB_ORIGIN)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let json: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    (status, json)
}

/// Sets the org's `active_blob_bytes`, creating the ledger row if needed.
async fn set_active_bytes(pool: &PgPool, org: Uuid, bytes: i64) {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, active_blob_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes",
    )
    .bind(org)
    .bind(bytes)
    .execute(pool)
    .await
    .unwrap();
}

/// The org's owner user id, for the `uploaded_by` of a blob row seeded by plain SQL.
async fn owner_user_id(pool: &PgPool, org: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT user_id FROM org_members WHERE org_id = $1 LIMIT 1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Writes an already-expired upload reservation of `size` bytes (its blob row included) and adds
/// `size` to the org's `reserved_bytes`, as the quota guard would have.
async fn seed_expired_reservation(pool: &PgPool, org: Uuid, size: i64) {
    let blob = Uuid::now_v7();
    let user = owner_user_id(pool, org).await;
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, \
          storage_key, detected_type, uploaded_at, expires_at) \
         VALUES ($1, $2, $3, $4, 'application/octet-stream', 'expired.bin', $5, 'ready', $6, \
          NULL, now(), now() + interval '1 hour')",
    )
    .bind(blob)
    .bind(org)
    .bind(vec![7_u8; 32])
    .bind(size)
    .bind(user)
    .bind(format!("blobs/{org}/{blob}"))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() - interval '1 hour')",
    )
    .bind(org)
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
    .bind(org)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

async fn reservation_count(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Creates the source doc the duplicates copy, as the signed-in owner.
async fn source_doc(app: &Router, cookie: &str) -> String {
    let (status, body) = request(
        app,
        cookie,
        "/v1/workspace/assets",
        json!({"kind": "doc", "title": "Source doc"}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body["id"].as_str().expect("the new asset id").to_owned()
}

#[tokio::test]
async fn duplicating_a_doc_succeeds_after_pruning_an_expired_reservation_at_the_limit() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let (org, cookie) = owner_session(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), Arc::clone(&auth));
    let source_id = source_doc(&app, &cookie).await;

    // At the limit only because of the expired reservation: the first attempt is refused, the
    // prune frees 100_000 bytes, and the retry duplicates the doc (Behaviour 9).
    set_active_bytes(
        &db.pool,
        org,
        i64::try_from(LIMIT_BYTES).unwrap() - EXPIRED_BYTES,
    )
    .await;
    seed_expired_reservation(&db.pool, org, EXPIRED_BYTES).await;
    let (status, body) = request(
        &app,
        &cookie,
        &format!("/v1/workspace/assets/{source_id}/duplicate"),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(
        reservation_count(&db.pool, org).await,
        0,
        "the expired reservation is gone"
    );

    db.finish().await;
}

#[tokio::test]
async fn duplicating_a_doc_at_the_limit_answers_409_workspace_storage_limit_reached() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let (org, cookie) = owner_session(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), Arc::clone(&auth));
    let source_id = source_doc(&app, &cookie).await;

    // Truly at the limit: nothing expired for a prune to free.
    set_active_bytes(&db.pool, org, i64::try_from(LIMIT_BYTES).unwrap()).await;
    let (status, body) = request(
        &app,
        &cookie,
        &format!("/v1/workspace/assets/{source_id}/duplicate"),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"]["code"], "workspace_storage_limit_reached");
    assert!(body["error"]["message"].is_string(), "{body}");
    assert!(body["error"].get("requestId").is_some(), "{body}");

    db.finish().await;
}
