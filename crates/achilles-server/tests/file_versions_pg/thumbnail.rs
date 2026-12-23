//! `PUT /v1/workspace/assets/{assetId}/thumbnail?versionId=`: a picture lands only on the
//! version the browser drew it from. Real PostgreSQL and real S3; the gated store only holds
//! the thumbnail `put` so a later version can arrive between the upload and the commit.

use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
use achilles_workspace::storage::{PgBlobQuotaGuard, reconcile_org};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use bytes::Bytes;
use http_body_util::BodyExt;
use sqlx::PgPool;
use tokio::sync::watch;
use tower::ServiceExt;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{blob, point, version};

const WEB_ORIGIN: &str = "http://web.allowed.test";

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
fn s3_config() -> Option<S3Config> {
    let read = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    let (Some(endpoint), Some(bucket), Some(access_key_id), Some(secret_access_key)) = (
        read("TEST_S3_ENDPOINT"),
        read("TEST_S3_BUCKET"),
        read("TEST_S3_ACCESS_KEY_ID"),
        read("TEST_S3_SECRET_ACCESS_KEY"),
    ) else {
        assert!(
            !read("CI").is_some_and(|value| value != "false"),
            "TEST_S3_* must be set for the thumbnail version test"
        );
        eprintln!("skipping the thumbnail version test: TEST_S3_* is not set");
        return None;
    };
    Some(S3Config {
        endpoint: endpoint.clone(),
        public_endpoint: endpoint,
        bucket,
        region: "us-east-1".to_owned(),
        access_key_id,
        secret_access_key,
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    })
}

/// A real S3 store that counts the puts and, while `hold` is set, keeps them back.
struct GatedStore {
    inner: S3ObjectStore,
    hold: AtomicBool,
    entered: AtomicUsize,
    release: watch::Sender<bool>,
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
            if self.hold.load(Ordering::SeqCst) {
                let mut released = self.release.subscribe();
                let _ = released.wait_for(|open| *open).await;
            }
            self.inner.put(key, bytes, content_type).await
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

/// One signed-in owner with an image file at version 1.
struct Fixture {
    db: TestDb,
    pool: PgPool,
    app: Router,
    store: Arc<GatedStore>,
    org: Uuid,
    cookie: String,
    asset: Uuid,
    first: Uuid,
}

impl Fixture {
    async fn new() -> Option<Self> {
        let config = s3_config()?;
        let db = TestDb::new().await;
        let pool = db.pool.clone();
        let perm: Arc<dyn achilles_perm::PermissionService> =
            Arc::new(PgPermissionService::new(pool.clone()));
        let store = Arc::new(GatedStore {
            inner: S3ObjectStore::new(&config).unwrap(),
            hold: AtomicBool::new(false),
            entered: AtomicUsize::new(0),
            release: watch::channel(false).0,
        });
        let contributors = achilles_server::storage_boot::quota_contributors();
        let guard = Arc::new(PgBlobQuotaGuard::new(1_000_000_000, contributors.clone()));
        let blobs = Arc::new(
            BlobService::new(pool.clone(), perm.clone(), store.clone(), config)
                .with_quota_guard(guard),
        );
        let hooks =
            achilles_server::storage_boot::workspace_hooks(1_000_000_000, &contributors).unwrap();
        let auth_service = Arc::new(AuthService::new(
            pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let (org, user, cookie) = owner_session(&pool, &auth_service).await;

        let content = blob(&pool, org, "image/jpeg").await;
        sqlx::query("UPDATE blobs SET uploaded_by = $2 WHERE id = $1")
            .bind(content)
            .bind(user)
            .execute(&pool)
            .await
            .unwrap();
        let caller = WorkspaceCaller {
            user_id: user,
            org_id: org,
            role: OrgRole::Owner,
            request_id: None,
        };
        let asset = WorkspaceService::new(pool.clone(), perm.clone(), hooks.clone())
            .attach_file(&caller, content, None, None)
            .await
            .unwrap()
            .id;
        let first: Uuid = sqlx::query_scalar(
            "SELECT current_file_version_id FROM workspace_assets WHERE id = $1",
        )
        .bind(asset)
        .fetch_one(&pool)
        .await
        .unwrap();

        let auth = AuthState::new(
            auth_service,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: WEB_ORIGIN.to_owned(),
                trusted_proxies: Vec::new(),
            },
            true,
            Duration::from_secs(3600),
        );
        let org_state = OrgState::new(auth.clone(), pool.clone(), perm.clone())
            .with_thumbnail_tasks(ThumbnailTasks::with_limits(64, 8))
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
        Some(Self {
            db,
            pool,
            app,
            store,
            org,
            cookie,
            asset,
            first,
        })
    }

    /// Version 2 as a new upload leaves it, with its bytes in the ledger. Not current yet.
    async fn add_second(&self) -> Uuid {
        let second = version(&self.pool, self.org, self.asset, 2).await;
        reconcile_org(&self.pool, self.org).await.unwrap();
        second
    }

    fn request(&self, version_id: Option<Uuid>) -> Request<Body> {
        let query = version_id.map_or_else(String::new, |id| format!("?versionId={id}"));
        Request::builder()
            .method("PUT")
            .uri(format!(
                "/v1/workspace/assets/{}/thumbnail{query}",
                self.asset
            ))
            .header("Origin", WEB_ORIGIN)
            .header("Cookie", self.cookie.clone())
            .header("Content-Type", "image/jpeg")
            // A 10x10 JPEG header the route's sniff and dimension checks accept.
            .body(Body::from(Bytes::from_static(&[
                0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x0A, 0x00, 0x0A, 0x03, 0x01, 0x22,
                0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xFF, 0xD9,
            ])))
            .unwrap()
    }

    /// The status and the error code of a thumbnail PUT.
    async fn put(&self, version_id: Option<Uuid>) -> (StatusCode, String) {
        let response = self
            .app
            .clone()
            .oneshot(self.request(version_id))
            .await
            .unwrap();
        status_and_code(response).await
    }

    async fn thumbnail_of(&self, version: Uuid) -> Option<Uuid> {
        sqlx::query_scalar("SELECT thumbnail_blob_id FROM workspace_file_versions WHERE id = $1")
            .bind(version)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    /// `(blob rows, reservations, reserved bytes)` of the organization.
    async fn stored(&self) -> (i64, i64, i64) {
        sqlx::query_as(
            "SELECT (SELECT count(*) FROM blobs WHERE org_id = $1), \
             (SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1), \
             (SELECT reserved_bytes FROM workspace_org_storage WHERE org_id = $1)",
        )
        .bind(self.org)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    /// The request is 409 `conflict` before anything reached the store or the database.
    async fn assert_refused_and_nothing_stored(&self, version_id: Option<Uuid>) {
        let before = self.stored().await;
        let puts = self.store.entered.load(Ordering::SeqCst);

        let (status, code) = self.put(version_id).await;

        assert_eq!(
            (status, code.as_str()),
            (StatusCode::CONFLICT, "conflict"),
            "versionId {version_id:?}"
        );
        assert_eq!(self.store.entered.load(Ordering::SeqCst), puts);
        assert_eq!(self.stored().await, before);
    }

    async fn finish(self) {
        drop(self.app);
        self.db.finish().await;
    }
}

/// An organization with one signed-in owner: (org id, user id, session cookie).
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

async fn status_and_code(response: axum::response::Response) -> (StatusCode, String) {
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
    let code = parsed["error"]["code"].as_str().unwrap_or("").to_owned();
    (status, code)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_id_that_is_not_the_current_version_is_refused_and_stores_nothing() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let second = f.add_second().await;

    // Version 2 exists and is not current yet.
    f.assert_refused_and_nothing_stored(Some(second)).await;
    point(&f.pool, f.asset, Some(second)).await;
    // Version 1 is old now.
    f.assert_refused_and_nothing_stored(Some(f.first)).await;

    assert_eq!(f.thumbnail_of(f.first).await, None);
    assert_eq!(f.thumbnail_of(second).await, None);
    assert_eq!(f.put(Some(second)).await.0, StatusCode::OK);
    assert!(f.thumbnail_of(second).await.is_some());
    assert_eq!(f.thumbnail_of(f.first).await, None);
    assert!(!reconcile_org(&f.pool, f.org).await.unwrap().has_drift());
    f.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_version_id_a_later_version_is_refused_and_stores_nothing() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let second = f.add_second().await;
    point(&f.pool, f.asset, Some(second)).await;

    f.assert_refused_and_nothing_stored(None).await;

    assert_eq!(f.thumbnail_of(second).await, None);
    f.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_that_becomes_old_during_the_upload_is_refused_and_released() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    f.store.hold.store(true, Ordering::SeqCst);
    let upload = tokio::spawn(f.app.clone().oneshot(f.request(Some(f.first))));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while f.store.entered.load(Ordering::SeqCst) == 0 {
        assert!(!upload.is_finished(), "answered before storing the picture");
        assert!(tokio::time::Instant::now() < deadline, "no put arrived");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let second = f.add_second().await;
    point(&f.pool, f.asset, Some(second)).await;
    f.store.release.send_replace(true);
    let (status, code) = status_and_code(upload.await.unwrap().unwrap()).await;

    assert_eq!((status, code.as_str()), (StatusCode::CONFLICT, "conflict"));
    assert_eq!(f.thumbnail_of(f.first).await, None);
    assert_eq!(f.thumbnail_of(second).await, None);
    let (_, reservations, reserved) = f.stored().await;
    assert_eq!((reservations, reserved), (0, 0));
    // The picture was stored before the commit refused it, so it is left to be reclaimed.
    let reclaims: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM blobs b JOIN scheduled_jobs j \
         ON j.org_id = b.org_id AND j.payload->>'blobId' = b.id::text \
         WHERE b.org_id = $1 AND b.filename = 'thumbnail.jpg' AND j.kind = 'blob.reclaim'",
    )
    .bind(f.org)
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(reclaims, 1);
    assert!(!reconcile_org(&f.pool, f.org).await.unwrap().has_drift());
    f.finish().await;
}
