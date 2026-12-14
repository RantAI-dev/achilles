#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Shared setup for the request lock-timeout acceptance tests: one migrated database per test on a
//! pool larger than the path count, the real router, invite-based users, and captured responses.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{
    AuthService, AuthSettings, ClientInfo, CompositeMembershipHook, LogOnly, NewInvite, OrgRole,
};
use achilles_blobs::{BlobService, ObjectStore, StoreError, VerifiedObject};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, S3Config, WebConfig};
use achilles_notify::{
    NotificationEvent, NotificationPublisher, NotificationRegistry, NotificationSource,
};
use achilles_perm::PgPermissionService;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::TicketSettings;
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use bytes::Bytes;
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

pub const WEB_ORIGIN: &str = "http://web.allowed.test";
pub const PASSWORD: &str = "strong-password-1234";

/// One migrated test database (a template copy) plus a wide pool to it: the perm `TestDb` pool is
/// capped at four, and Test 1 runs more concurrent requests than that. `with_acquire_timeout`
/// adds a second pool to the same database carrying the short acquire limit under test; setup
/// and direct assertions stay on the wide pool, so a slow moment there never meets the short
/// limit that only the requests under test should hit.
pub struct SharedDb {
    inner: pg::TestDb,
    pub pool: PgPool,
    limited: Option<PgPool>,
}

impl SharedDb {
    pub async fn new(max_connections: u32) -> Self {
        Self::connect(max_connections, None).await
    }

    pub async fn with_acquire_timeout(max_connections: u32, acquire_timeout: Duration) -> Self {
        Self::connect(max_connections, Some(acquire_timeout)).await
    }

    async fn connect(max_connections: u32, acquire_timeout: Option<Duration>) -> Self {
        let inner = pg::TestDb::new().await;
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let pool = PgPoolOptions::new()
            .max_connections(max_connections)
            .connect_with(
                options
                    .clone()
                    .database(inner.db_name())
                    .options([("synchronous_commit", "off")]),
            )
            .await
            .expect("connect the wide pool to the test database");
        let limited = acquire_timeout.map(|timeout| {
            // Lazy, as `Db::connect_lazy` builds every app pool: the eager connect of
            // `connect_with` would itself have to fit inside the short limit.
            PgPoolOptions::new()
                .max_connections(max_connections)
                .acquire_timeout(timeout)
                .connect_lazy_with(
                    options
                        .database(inner.db_name())
                        .options([("synchronous_commit", "off")]),
                )
        });
        Self {
            inner,
            pool,
            limited,
        }
    }

    /// The short-acquire-limit pool under test. Only the router or service under test holds it;
    /// setup and direct database assertions use `pool`.
    pub fn limited_pool(&self) -> &PgPool {
        self.limited
            .as_ref()
            .expect("no short-limit pool: built with SharedDb::new")
    }

    pub async fn finish(self) {
        if let Some(limited) = self.limited {
            limited.close().await;
        }
        self.pool.close().await;
        self.inner.finish().await;
    }
}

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
        _conn: &'a mut sqlx::PgConnection,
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
    ) -> achilles_realtime::BoxFuture<'a, Result<Vec<bool>, achilles_notify::SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}

/// An object store that only errors: blob create presigns locally and never calls the store, so a
/// refusing stub proves the tested path needs no object store.
pub struct StubStore;

fn store_refused<T>() -> achilles_blobs::BoxFuture<'static, Result<T, StoreError>> {
    Box::pin(async {
        Err(StoreError::Upstream(
            "no object store in this test".to_owned(),
        ))
    })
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

pub fn blob_service_for(
    pool: &PgPool,
    perm: Arc<dyn achilles_perm::PermissionService>,
) -> Arc<BlobService> {
    Arc::new(BlobService::new(
        pool.clone(),
        perm,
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
    ))
}

/// The real router as `main` builds it (minus meetings), over `pool`, with a stub-backed blob
/// service so `/v1/blobs` reaches its database code.
pub fn build_router(pool: PgPool, auth_svc: Arc<AuthService>) -> Router {
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let blobs = blob_service_for(&pool, Arc::clone(&perm));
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
    // The real membership hook, as `serve.rs` attaches it: deactivation runs the chat hand-over
    // inside the admin transaction instead of the no-op default.
    let notify = Arc::new(Notify::new());
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm)).with_membership_hook(
        Arc::new(CompositeMembershipHook::new().with(Arc::new(
            achilles_message::ChatMembershipHook::with_wake(Arc::clone(&notify)),
        ))),
    );
    let tickets = Arc::new(achilles_realtime::ticket::TicketStore::new(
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
        Arc::clone(&notify),
        Some(Arc::clone(&blobs)),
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

pub fn auth_service_for(pool: &PgPool) -> Arc<AuthService> {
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

pub fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

/// One organization with its owner signed in: the owner id, email and session cookie.
pub struct OrgPeople {
    pub org_id: Uuid,
    pub owner_id: Uuid,
    pub owner_cookie: String,
}

/// Creates an organization whose bootstrap owner has accepted the invite.
pub async fn make_org(db: &SharedDb, auth_svc: &AuthService, tag: &str) -> OrgPeople {
    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let owner_email = format!("{tag}-owner@acme.test");
    let mut tx = db.pool.begin().await.expect("begin org tx");
    let invite = create_org_with_owner(
        &mut tx,
        auth_svc,
        OrgCreation::Bootstrap,
        org_id,
        "Acme",
        owner_id,
        &owner_email,
        "Owner",
    )
    .await
    .expect("create org with owner");
    tx.commit().await.expect("commit org");
    let token = invite.link.rsplit_once("/invite/").expect("invite link").1;
    let session = auth_svc
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .expect("owner accepts invite");
    OrgPeople {
        org_id,
        owner_id,
        owner_cookie: format!("achilles_session={}", session.token),
    }
}

/// Invites one member into the org and opens their session; returns the user id and cookie.
pub async fn invite_member(
    db: &SharedDb,
    auth_svc: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
    name: &str,
) -> (Uuid, String) {
    let mut tx = db.pool.begin().await.expect("begin invite tx");
    let prepared = auth_svc
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: email.to_owned(),
                display_name: name.to_owned(),
                role: OrgRole::Member,
                invited_by: Some(invited_by),
            },
        )
        .await
        .expect("prepare invite");
    tx.commit().await.expect("commit invite");
    let token = prepared.link.rsplit_once("/invite/").expect("link").1;
    let session = auth_svc
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .expect("accept invite");
    (
        prepared.user_id,
        format!("achilles_session={}", session.token),
    )
}

/// Invites one member without accepting: the invite stays pending, for resend paths.
pub async fn invite_pending_member(
    db: &SharedDb,
    auth_svc: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
    name: &str,
) -> Uuid {
    let mut tx = db.pool.begin().await.expect("begin invite tx");
    let prepared = auth_svc
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: email.to_owned(),
                display_name: name.to_owned(),
                role: OrgRole::Member,
                invited_by: Some(invited_by),
            },
        )
        .await
        .expect("prepare invite");
    tx.commit().await.expect("commit invite");
    prepared.user_id
}

/// The session id a user's latest sign-in opened.
pub async fn session_id_for(db: &SharedDb, org_id: Uuid, user_id: Uuid) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM sessions WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_one(&db.pool)
    .await
    .expect("session row")
}

/// One HTTP request through the real router, with the pieces the assertions need kept.
#[derive(Clone, Debug)]
pub struct Case {
    pub name: &'static str,
    pub method: &'static str,
    pub uri: String,
    pub cookie: Option<String>,
    pub body: Option<Value>,
    pub headers: Vec<(String, String)>,
    /// Status the same request answers once the blocker ends.
    pub expect_status: u16,
    /// Statements the blocker runs to hold this path's first lock. Test-generated ids only.
    pub locks: Vec<String>,
    /// `(label, SQL returning one text value)` probes of this path's target rows.
    pub probes: Vec<(String, String)>,
}

/// What one request through the router answered.
#[derive(Debug)]
pub struct Captured {
    pub status: StatusCode,
    pub retry_after: Option<String>,
    pub request_id: Option<String>,
    pub body: String,
}

pub async fn execute_case(app: &Router, case: &Case) -> Captured {
    let mut builder = Request::builder()
        .method(case.method)
        .uri(case.uri.as_str())
        .header(header::ORIGIN, WEB_ORIGIN);
    if let Some(cookie) = &case.cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    for (name, value) in &case.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let body = match &case.body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    let response = app
        .clone()
        .oneshot(builder.body(body).expect("build request"))
        .await
        .expect("oneshot");
    let status = response.status();
    let retry_after = response
        .headers()
        .get(header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let request_id = response
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("response body")
        .to_bytes();
    Captured {
        status,
        retry_after,
        request_id,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

/// Acquires one connection to hold while the short-limit pool is exhausted. Opening a new
/// physical connection can itself miss the short limit on a loaded machine, so a timed-out
/// attempt retries: the pool's size and limit are unchanged, only the test-side hold waits
/// longer. Only the test's own holds may retry; the requests under test never do.
pub async fn hold_pool_connection(
    pool: &PgPool,
    label: &str,
) -> sqlx::pool::PoolConnection<sqlx::Postgres> {
    let mut retries = 0;
    loop {
        match pool.acquire().await {
            Ok(conn) => return conn,
            Err(sqlx::Error::PoolTimedOut) if retries < 20 => retries += 1,
            Err(err) => panic!("hold {label}: {err}"),
        }
    }
}

/// Opens the short-limit pool's first physical connection before the requests under test
/// begin: an acquire that opens a new connection can itself miss the short limit on a loaded
/// machine, and the first request to pay for that must not be one under test. The connection
/// goes back to the pool idle, so the requests reuse it without opening one.
pub async fn warm_limited_pool(db: &SharedDb) {
    drop(hold_pool_connection(db.limited_pool(), "warm-up").await);
}

/// Ends every backend of this database that waits on a lock. A request that never answered keeps
/// its statement queued; when the blocker releases the lock, that statement would run and commit,
/// and the probes would show a write the request never reported.
pub async fn terminate_lock_waiters(pool: &PgPool) {
    sqlx::raw_sql(AssertSqlSafe(
        "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity \
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'"
            .to_owned(),
    ))
    .execute(pool)
    .await
    .expect("end the requests that never answered");
}

/// Runs a probe statement that returns one text value.
pub async fn probe_text(pool: &PgPool, sql: &str) -> String {
    sqlx::query_scalar::<_, String>(AssertSqlSafe(sql.to_owned()))
        .fetch_one(pool)
        .await
        .unwrap_or_else(|err| panic!("probe failed: {sql}: {err}"))
}

/// The whole-database counts a blocked request must not change.
pub async fn global_snapshot(pool: &PgPool) -> Vec<(String, String)> {
    let mut rows = Vec::new();
    for (label, table) in [
        ("outbox_events", "outbox_events"),
        ("audit_logs", "audit_logs"),
        ("scheduled_jobs", "scheduled_jobs"),
        ("sessions", "sessions"),
    ] {
        let sql = format!("SELECT count(*)::text FROM {table}");
        rows.push((label.to_owned(), probe_text(pool, &sql).await));
    }
    rows
}
