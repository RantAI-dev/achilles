#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The Drive download routes name the asset in the `blob.download_issued` audit row,
//! through HTTP against an in-process router: a direct download writes `assetId` for
//! the asset in the path, a share-link download writes it beside `shareLinkId`, and a
//! duplicated file downloaded directly writes the copy's id although copy and source
//! share one blob. Needs `--features pg-tests` and `TEST_DATABASE_URL`. Signing a
//! download never touches object storage, so the blob service runs on a stub store.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly};
use achilles_blobs::{BlobService, ObjectStore, StoreError, VerifiedObject};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, S3Config, WebConfig};
use achilles_crdt::CrdtDuplicateHook;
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
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::storage::PgUploadReservationReleaser;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use bytes::Bytes;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
/// The Workspace storage quota handed to the hooks: far above the one seeded blob.
const STORAGE_LIMIT_BYTES: u64 = 10_000_000;
/// The seeded blob's size, reserved before it is attached.
const BLOB_BYTES: i64 = 200;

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

/// A store that refuses every call: issuing a presigned download signs locally, so the
/// download routes under test never reach it.
struct StubStore;
fn store_refused<T>() -> achilles_blobs::BoxFuture<'static, Result<T, StoreError>> {
    Box::pin(async { Err(StoreError::Upstream("stub store".to_owned())) })
}
impl ObjectStore for StubStore {
    fn head<'a>(
        &'a self,
        _key: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<Option<u64>, StoreError>> {
        store_refused()
    }
    fn copy<'a>(
        &'a self,
        _from: &'a str,
        _to: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<(), StoreError>> {
        store_refused()
    }
    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> achilles_blobs::BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        store_refused()
    }
    fn delete<'a>(
        &'a self,
        _key: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<(), StoreError>> {
        store_refused()
    }
    fn put<'a>(
        &'a self,
        _key: &'a str,
        _bytes: Bytes,
        _content_type: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<(), StoreError>> {
        store_refused()
    }
}

/// The hooks the booted server registers for Drive files: the storage quota, the
/// reservation releaser and both duplicate hooks.
fn hooks() -> WorkspaceHooks {
    WorkspaceHooks::builder()
        .with_storage_quota_bytes(STORAGE_LIMIT_BYTES)
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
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
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let blobs = Arc::new(BlobService::new(
        pool.clone(),
        Arc::clone(&perm),
        Arc::new(StubStore),
        S3Config {
            endpoint: "https://s3.example.test".to_owned(),
            public_endpoint: "https://s3.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "test-key".to_owned(),
            secret_access_key: "test-secret".to_owned(),
            timeout: Duration::from_secs(5),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        },
    ));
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
        Some(blobs),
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

/// An organization with one owner who is signed in. Returns the org id, the owner's
/// user id and the session cookie.
async fn owner_session(pool: &PgPool, auth: &AuthService) -> (Uuid, Uuid, String) {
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
        session.me.user.id,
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
    let json: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    (status, json)
}

/// A `ready` PDF blob of [`BLOB_BYTES`] bytes uploaded by `by`.
async fn seed_ready_blob(pool: &PgPool, org: Uuid, by: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'application/pdf', 'report.pdf', $5, 'ready', $6, \
          'application/pdf', now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(BLOB_BYTES)
    .bind(by)
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    id
}

/// The upload reservation attaching `blob` consumes, as the upload route would write.
async fn seed_reservation(pool: &PgPool, org: Uuid, blob: Uuid) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org)
    .bind(blob)
    .bind(BLOB_BYTES)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(BLOB_BYTES)
    .execute(pool)
    .await
    .unwrap();
}

/// Attaches `blob` as a new Drive file through the real route; returns the asset id.
async fn attach_file(app: &Router, cookie: &str, blob: Uuid) -> String {
    let (status, body) = request(
        app,
        cookie,
        "POST",
        "/v1/workspace/files",
        Some(json!({"blobId": blob.to_string()})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body["id"].as_str().expect("the new asset id").to_owned()
}

/// The `assetId` and `shareLinkId` of the newest `blob.download_issued` audit row for
/// `blob`, read back from the real audit row.
async fn latest_download_audit(pool: &PgPool, blob: Uuid) -> (Option<String>, Option<String>) {
    sqlx::query_as(
        "SELECT metadata ->> 'assetId', metadata ->> 'shareLinkId' FROM audit_logs \
         WHERE object_id = $1 AND action = 'blob.download_issued' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(blob)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_direct_drive_download_writes_the_asset_id_in_the_audit_metadata() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let (org, user, cookie) = owner_session(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), Arc::clone(&auth));
    let blob = seed_ready_blob(&db.pool, org, user).await;
    seed_reservation(&db.pool, org, blob).await;
    let asset_id = attach_file(&app, &cookie, blob).await;

    let (status, body) = request(
        &app,
        &cookie,
        "GET",
        &format!("/v1/workspace/assets/{asset_id}/download"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["url"].is_string(), "{body}");

    let (recorded_asset, recorded_link) = latest_download_audit(&db.pool, blob).await;
    assert_eq!(
        recorded_asset.as_deref(),
        Some(asset_id.as_str()),
        "the download audit names the asset in the path"
    );
    assert_eq!(recorded_link, None, "a direct download has no share link");

    db.finish().await;
}

#[tokio::test]
async fn a_share_link_download_writes_the_asset_id_beside_the_share_link_id() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let (org, user, cookie) = owner_session(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), Arc::clone(&auth));
    let blob = seed_ready_blob(&db.pool, org, user).await;
    seed_reservation(&db.pool, org, blob).await;
    let asset_id = attach_file(&app, &cookie, blob).await;

    let (status, created) = request(
        &app,
        &cookie,
        "POST",
        &format!("/v1/workspace/assets/{asset_id}/share-links"),
        Some(json!({"role": "viewer", "audience": "members"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let link_id = created["id"].as_str().expect("the new link id").to_owned();
    let token = created["token"]
        .as_str()
        .expect("the new link token")
        .to_owned();

    let (status, body) = request(
        &app,
        &cookie,
        "POST",
        "/v1/workspace/share-links/download",
        Some(json!({"token": token})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["url"].is_string(), "{body}");

    let (recorded_asset, recorded_link) = latest_download_audit(&db.pool, blob).await;
    assert_eq!(
        recorded_asset.as_deref(),
        Some(asset_id.as_str()),
        "the download audit names the linked asset"
    );
    assert_eq!(
        recorded_link.as_deref(),
        Some(link_id.as_str()),
        "the share link id is still recorded beside it"
    );

    db.finish().await;
}

#[tokio::test]
async fn a_duplicate_downloaded_directly_writes_the_copy_id_not_the_original() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let (org, user, cookie) = owner_session(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), Arc::clone(&auth));
    let blob = seed_ready_blob(&db.pool, org, user).await;
    seed_reservation(&db.pool, org, blob).await;
    let asset_id = attach_file(&app, &cookie, blob).await;

    let (status, body) = request(
        &app,
        &cookie,
        "POST",
        &format!("/v1/workspace/assets/{asset_id}/duplicate"),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let copy_id = body["id"].as_str().expect("the copy asset id").to_owned();
    assert_ne!(copy_id, asset_id, "the duplicate is a new asset");

    // Copy and source share one blob, so only the audit's assetId can tell them apart.
    let copy_blob: Uuid = sqlx::query_scalar(
        "SELECT blob_id FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2",
    )
    .bind(org)
    .bind(Uuid::parse_str(&copy_id).unwrap())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(copy_blob, blob, "the copy is served from the source blob");

    let (status, body) = request(
        &app,
        &cookie,
        "GET",
        &format!("/v1/workspace/assets/{copy_id}/download"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["url"].is_string(), "{body}");

    let (recorded_asset, recorded_link) = latest_download_audit(&db.pool, blob).await;
    assert_eq!(
        recorded_asset.as_deref(),
        Some(copy_id.as_str()),
        "the download audit names the copy that was downloaded"
    );
    assert_ne!(
        recorded_asset.as_deref(),
        Some(asset_id.as_str()),
        "it does not name the original"
    );
    assert_eq!(recorded_link, None, "a direct download has no share link");

    db.finish().await;
}
