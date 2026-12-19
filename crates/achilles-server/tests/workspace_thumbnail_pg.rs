#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `PUT /v1/workspace/assets/{assetId}/thumbnail` shares its 64 detached-task places
//! fairly between organizations: while one organization's thumbnails are held against
//! slow storage, a second organization still gets a place through the route, and the
//! place comes back after success, an error, a panic, a timeout and a client that
//! disconnects. Real PostgreSQL and real S3 (SeaweedFS); the gated store only delays
//! or fails the thumbnail `put` the route waits on.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, OrgRole, SessionContext};
use achilles_blobs::{
    BlobService, BoxFuture, ListedPage, ObjectStore, S3ObjectStore, StoreError, VerifiedObject,
};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::WebConfig;
use achilles_core::s3_config::S3Config;
use achilles_notify::{NotificationEvent, NotificationPublisher, NotificationRegistry};
use achilles_perm::PgPermissionService;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::{
    AppState, AuthState, ChatState, NotificationsState, OrgState, ProbeError, ReadinessProbe,
    ThumbnailTasks, WsState, build_app_with_notifications,
};
use achilles_workspace::WorkspaceService;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::storage::PgBlobQuotaGuard;
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use bytes::Bytes;
use http_body_util::BodyExt;
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const MODE_OPEN: u8 = 0;
const MODE_PAUSE: u8 = 1;
const MODE_FAIL: u8 = 2;
const MODE_PANIC: u8 = 3;

struct DenySessions;

impl SessionCheck for DenySessions {
    fn session_by_id(
        &self,
        _session_id: Uuid,
    ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
        Box::pin(async { Err(SessionCheckError::Inactive) })
    }
}

struct NoVisibility;

impl PresenceVisibility for NoVisibility {
    fn visible<'a>(
        &'a self,
        _viewer: &'a SessionContext,
        _targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<std::collections::HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(std::collections::HashSet::new()) })
    }
}

struct NullPublisher;

impl NotificationPublisher for NullPublisher {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, _event: NotificationEvent) {}
}

struct OkProbe;

impl ReadinessProbe for OkProbe {
    fn check_postgres(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ProbeError>> + Send + '_>>
    {
        Box::pin(async { Ok(()) })
    }
}

/// Same `TEST_S3_*` gate as the other real-S3 tests: skip locally when unset, never in CI.
fn real_s3_config(timeout: Duration) -> Option<S3Config> {
    let missing: Vec<&str> = [
        "TEST_S3_ENDPOINT",
        "TEST_S3_BUCKET",
        "TEST_S3_ACCESS_KEY_ID",
        "TEST_S3_SECRET_ACCESS_KEY",
    ]
    .iter()
    .copied()
    .filter(|name| std::env::var(name).map_or(true, |v| v.is_empty()))
    .collect();
    if !missing.is_empty() {
        let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty() && v != "false");
        if ci {
            panic!(
                "{} must be set for the workspace thumbnail test",
                missing.join(", ")
            );
        }
        eprintln!(
            "skipping workspace thumbnail test: missing {}",
            missing.join(", ")
        );
        return None;
    }
    let env_var = |name: &str| std::env::var(name).expect("checked present above");
    let endpoint = env_var("TEST_S3_ENDPOINT");
    Some(S3Config {
        endpoint: endpoint.clone(),
        public_endpoint: endpoint,
        bucket: env_var("TEST_S3_BUCKET"),
        region: "us-east-1".to_owned(),
        access_key_id: env_var("TEST_S3_ACCESS_KEY_ID"),
        secret_access_key: env_var("TEST_S3_SECRET_ACCESS_KEY"),
        timeout,
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    })
}

/// Delegates to a real S3 store, holding `put` until the test releases it (or failing
/// or panicking there, by mode), so a thumbnail task can be kept running at will.
struct GatedStore {
    inner: Arc<S3ObjectStore>,
    mode: Arc<AtomicU8>,
    entered: Arc<AtomicUsize>,
    release: Arc<tokio::sync::watch::Sender<bool>>,
    _release_open: tokio::sync::watch::Receiver<bool>,
}

impl GatedStore {
    fn entered_count(&self) -> usize {
        self.entered.load(Ordering::SeqCst)
    }

    fn set_mode(&self, mode: u8) {
        self.mode.store(mode, Ordering::SeqCst);
    }

    fn release_all(&self) {
        let _ = self.release.send(true);
    }
}

impl ObjectStore for GatedStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        self.inner.head(key)
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.copy(from, to)
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        self.inner.read_verified(key, max_bytes)
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.delete(key)
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.entered.fetch_add(1, Ordering::SeqCst);
            match self.mode.load(Ordering::SeqCst) {
                MODE_PAUSE => {
                    let mut released = self.release.subscribe();
                    let _ = released.wait_for(|open| *open).await;
                    self.inner.put(key, bytes, content_type).await
                }
                MODE_FAIL => Err(StoreError::Upstream("gated put failure".to_owned())),
                MODE_PANIC => panic!("PANIC_MARKER_THUMBNAIL_PUT"),
                _ => self.inner.put(key, bytes, content_type).await,
            }
        })
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner
            .put_with_content_disposition(key, bytes, content_type, content_disposition)
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        self.inner.list_prefix(prefix, continuation_token)
    }
}

/// An organization with one owner who is signed in: (org id, user id, session cookie).
async fn owner_session(pool: &PgPool, email: &str) -> (Uuid, Uuid, String) {
    let auth = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    };
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        &auth,
        OrgCreation::Bootstrap,
        Uuid::now_v7(),
        "Acme",
        Uuid::now_v7(),
        email,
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

/// A 10x10 JPEG header the route's sniff and dimension checks accept.
fn jpeg_bytes() -> Bytes {
    Bytes::from_static(&[
        0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x0A, 0x00, 0x0A, 0x03, 0x01, 0x22, 0x00,
        0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xFF, 0xD9,
    ])
}

/// A ready image blob with its quota reservation, as the upload door leaves it.
async fn ready_image_blob(pool: &PgPool, org: Uuid, user: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 200, 'image/jpeg', 'photo.jpg', $4, 'ready', $5, 'image/jpeg', \
          now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(user)
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, 200, now() + interval '1 hour')",
    )
    .bind(org)
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, 200) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + 200",
    )
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    id
}

struct Fixture {
    db: pg::TestDb,
    pool: PgPool,
    app: Router,
    store: Arc<GatedStore>,
    tasks: ThumbnailTasks,
    first: (Uuid, String, Uuid),
    second: (Uuid, String, Uuid),
}

impl Fixture {
    async fn new(tasks: ThumbnailTasks, timeout: Duration) -> Option<Self> {
        let config = real_s3_config(timeout)?;
        let db = pg::TestDb::new().await;
        let pool = db.pool.clone();
        let perm: Arc<dyn achilles_perm::PermissionService> =
            Arc::new(PgPermissionService::new(pool.clone()));
        let inner = Arc::new(S3ObjectStore::new(&config).unwrap());
        let (release_tx, release_rx) = tokio::sync::watch::channel(false);
        let store = Arc::new(GatedStore {
            inner,
            mode: Arc::new(AtomicU8::new(MODE_OPEN)),
            entered: Arc::new(AtomicUsize::new(0)),
            release: Arc::new(release_tx),
            _release_open: release_rx,
        });
        let contributors = achilles_server::storage_boot::quota_contributors();
        let quota_guard = Arc::new(PgBlobQuotaGuard::new(1_000_000_000, contributors.clone()));
        let blobs = Arc::new(
            BlobService::new(pool.clone(), perm.clone(), store.clone(), config)
                .with_quota_guard(quota_guard),
        );
        let hooks =
            achilles_server::storage_boot::workspace_hooks(1_000_000_000, &contributors).unwrap();
        let service = WorkspaceService::new(pool.clone(), perm.clone(), hooks.clone());
        let mut sides = Vec::new();
        for email in ["first@acme.test", "second@acme.test"] {
            let (org_id, user_id, cookie) = owner_session(&pool, email).await;
            let blob = ready_image_blob(&pool, org_id, user_id).await;
            let caller = WorkspaceCaller {
                user_id,
                org_id,
                role: OrgRole::Owner,
                request_id: None,
            };
            let view = service
                .attach_file(&caller, blob, None, None)
                .await
                .unwrap();
            sides.push((org_id, cookie, view.id));
        }
        let auth_svc = Arc::new(AuthService::new(
            pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let auth = AuthState::new(
            auth_svc,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: WEB_ORIGIN.to_owned(),
                trusted_proxies: Vec::new(),
            },
            true,
            Duration::from_secs(3600),
        );
        let org_state = OrgState::new(auth.clone(), pool.clone(), perm.clone())
            .with_thumbnail_tasks(tasks.clone())
            .with_workspace_hooks(hooks);
        // The full builder, because only it mounts the Workspace routes.
        let tickets = Arc::new(TicketStore::new(
            Arc::new(SystemClock),
            TicketSettings::default(),
        ));
        let gateway = Gateway::new(
            GatewaySettings::default(),
            Arc::clone(&tickets),
            Arc::new(DenySessions),
            Arc::new(NoVisibility),
            Arc::new(BroadcastBus::new(256)),
        );
        let ws = WsState::new(auth.clone(), gateway, tickets, Vec::new());
        let chat = ChatState::new(
            auth.clone(),
            pool.clone(),
            perm.clone(),
            Arc::new(tokio::sync::Notify::new()),
            Some(blobs.clone()),
        );
        let notifications = NotificationsState::new(
            auth,
            pool.clone(),
            Arc::new(NotificationRegistry::new()),
            Arc::new(NullPublisher),
        );
        let app = build_app_with_notifications(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            org_state,
            Some(blobs),
            ws,
            chat,
            notifications,
        );
        let mut sides = sides.into_iter();
        Some(Self {
            db,
            pool,
            app,
            store,
            tasks,
            first: sides.next().unwrap(),
            second: sides.next().unwrap(),
        })
    }

    fn thumbnail_request(&self, side: &(Uuid, String, Uuid)) -> Request<Body> {
        Request::builder()
            .method("PUT")
            .uri(format!("/v1/workspace/assets/{}/thumbnail", side.2))
            .header("Origin", WEB_ORIGIN)
            .header("Cookie", side.1.clone())
            .header("Content-Type", "image/jpeg")
            .body(Body::from(jpeg_bytes()))
            .unwrap()
    }

    async fn wait_entered(&self, expected: usize) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        while self.store.entered_count() < expected {
            assert!(
                tokio::time::Instant::now() < deadline,
                "only {} thumbnail puts reached storage",
                self.store.entered_count()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn thumbnail_blob(&self, side: &(Uuid, String, Uuid)) -> Option<Uuid> {
        sqlx::query_scalar(
            "SELECT thumbnail_blob_id FROM workspace_file_versions \
             WHERE org_id = $1 AND asset_id = $2",
        )
        .bind(side.0)
        .bind(side.2)
        .fetch_optional(&self.pool)
        .await
        .unwrap()
        .flatten()
    }
}

async fn status_and_code(
    response: axum::response::Response,
) -> (axum::http::StatusCode, serde_json::Value, String) {
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&body).into_owned();
    let parsed: serde_json::Value =
        serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
    (status, parsed, text)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn second_org_gets_a_place_while_the_first_holds_its_whole_share() {
    // The share is scaled down to two places so the test stays light; the bounds
    // themselves are the production total and per-org share.
    let tasks = ThumbnailTasks::with_limits(64, 2);
    let Some(f) = Fixture::new(tasks, Duration::from_secs(30)).await else {
        return;
    };
    f.store.set_mode(MODE_PAUSE);

    // The first organization holds its whole share, paused in slow storage.
    let mut held = Vec::new();
    for _ in 0..2 {
        let app = f.app.clone();
        let request = f.thumbnail_request(&f.first);
        held.push(tokio::spawn(async move { app.oneshot(request).await }));
    }
    f.wait_entered(2).await;

    // Its next thumbnail is refused at once with the route's 503.
    let refused = tokio::time::timeout(
        Duration::from_secs(10),
        f.app.clone().oneshot(f.thumbnail_request(&f.first)),
    )
    .await
    .expect("the over-share thumbnail is refused at once")
    .unwrap();
    assert_eq!(refused.headers().get("Retry-After").unwrap(), "5");
    let (status, body, _) = status_and_code(refused).await;
    assert_eq!(status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "unavailable");

    // The second organization still gets a place through the route: its put runs.
    let second_handle = {
        let app = f.app.clone();
        let request = f.thumbnail_request(&f.second);
        tokio::spawn(async move { app.oneshot(request).await })
    };
    f.wait_entered(3).await;

    f.store.set_mode(MODE_OPEN);
    f.store.release_all();
    for handle in held {
        let (status, _, _) = status_and_code(handle.await.unwrap().unwrap()).await;
        assert_eq!(status, axum::http::StatusCode::OK);
    }
    let (status, _, _) = status_and_code(second_handle.await.unwrap().unwrap()).await;
    assert_eq!(status, axum::http::StatusCode::OK);
    assert!(f.thumbnail_blob(&f.first).await.is_some());
    assert!(f.thumbnail_blob(&f.second).await.is_some());

    // Places come back after success: the first organization uploads again at once.
    let again = f
        .app
        .clone()
        .oneshot(f.thumbnail_request(&f.first))
        .await
        .unwrap();
    let (status, _, _) = status_and_code(again).await;
    assert_eq!(status, axum::http::StatusCode::OK);
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn thumbnail_place_returns_after_error_panic_and_disconnect() {
    // Limit one: a leaked place on any path would refuse the next upload with 503.
    let tasks = ThumbnailTasks::with_limits(64, 1);
    let Some(f) = Fixture::new(tasks, Duration::from_secs(30)).await else {
        return;
    };

    // A storage error frees the place.
    f.store.set_mode(MODE_FAIL);
    let failed = f
        .app
        .clone()
        .oneshot(f.thumbnail_request(&f.first))
        .await
        .unwrap();
    let (status, body, _) = status_and_code(failed).await;
    assert_eq!(status, axum::http::StatusCode::BAD_GATEWAY);
    assert_eq!(body["error"]["code"], "upstream_failed");

    // A panic in storage frees the place and answers 500 without the panic text.
    f.store.set_mode(MODE_PANIC);
    let panicked = f
        .app
        .clone()
        .oneshot(f.thumbnail_request(&f.first))
        .await
        .unwrap();
    let (status, body, text) = status_and_code(panicked).await;
    assert_eq!(status, axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(body["error"]["code"], "internal");
    assert!(
        !text.contains("PANIC_MARKER_THUMBNAIL_PUT"),
        "panic text leaked into the response: {text}"
    );

    // Success frees the place (and the uploads above prove the error paths did).
    f.store.set_mode(MODE_OPEN);
    let ok = f
        .app
        .clone()
        .oneshot(f.thumbnail_request(&f.first))
        .await
        .unwrap();
    let (status, _, _) = status_and_code(ok).await;
    assert_eq!(status, axum::http::StatusCode::OK);

    // A client that disconnects mid-upload frees the place when the detached
    // task ends, and shutdown still waits for that task.
    f.store.set_mode(MODE_PAUSE);
    let entered_before = f.store.entered_count();
    let handle = {
        let app = f.app.clone();
        let request = f.thumbnail_request(&f.first);
        tokio::spawn(async move { app.oneshot(request).await })
    };
    f.wait_entered(entered_before + 1).await;
    handle.abort();
    let _ = handle.await;
    f.store.set_mode(MODE_OPEN);
    f.store.release_all();
    tokio::time::timeout(Duration::from_secs(10), f.tasks.wait())
        .await
        .expect("the detached thumbnail ends after the disconnect");

    let again = f
        .app
        .clone()
        .oneshot(f.thumbnail_request(&f.first))
        .await
        .unwrap();
    let (status, _, _) = status_and_code(again).await;
    assert_eq!(
        status,
        axum::http::StatusCode::OK,
        "a disconnected thumbnail frees its place"
    );
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn thumbnail_place_returns_after_a_storage_timeout() {
    // Limit one, and storage that never answers within the client's timeout.
    let tasks = ThumbnailTasks::with_limits(64, 1);
    let Some(f) = Fixture::new(tasks, Duration::from_millis(500)).await else {
        return;
    };
    f.store.set_mode(MODE_PAUSE);
    let timed_out = tokio::time::timeout(
        Duration::from_secs(10),
        f.app.clone().oneshot(f.thumbnail_request(&f.first)),
    )
    .await
    .expect("the thumbnail times out instead of hanging")
    .unwrap();
    let (status, body, _) = status_and_code(timed_out).await;
    assert_eq!(status, axum::http::StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(body["error"]["code"], "timeout");

    f.store.set_mode(MODE_OPEN);
    f.store.release_all();
    let again = f
        .app
        .clone()
        .oneshot(f.thumbnail_request(&f.first))
        .await
        .unwrap();
    let (status, _, _) = status_and_code(again).await;
    assert_eq!(
        status,
        axum::http::StatusCode::OK,
        "a timed-out thumbnail frees its place"
    );
    f.db.finish().await;
}
