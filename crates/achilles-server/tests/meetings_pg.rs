#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for W3-5 server wiring:
//! 1. `seed-dev` creates `meetings.json` once and is idempotent on repeat runs.
//! 2. `/v1/meetings` returns 503 with `Retry-After` when authenticated without a media plane.
//! 3. `/v1/auth/me` lists `meetings` only when a media plane is configured.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::path::Path;
use std::pin::Pin;
use std::process::{Command, Output, Stdio};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::WebConfig;
use achilles_meetings::MediaPlane;
use achilles_meetings::calls::CallService;
use achilles_meetings::livekit::NoopMediaPlane;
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
    AppState, AuthState, CAPABILITIES, CallsState, ChatState, LiveKitWebhookState, MeetingsState,
    NotificationsState, OrgState, ProbeError, ReadinessProbe, WsState, build_app_with_meetings,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool, Row};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use db_guard::DbGuard;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const SOURCE_FIXTURES: &str = "../../apps/web/src/demo/fixtures";
const WEB_ORIGIN: &str = "http://web.allowed.test";

struct TestDb {
    admin: PgPool,
    pool: PgPool,
    name: String,
    guard: DbGuard,
}

impl TestDb {
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .expect("connect to TEST_DATABASE_URL");
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        // Tracked before the CREATE, so a panic before `finish` still drops the database.
        let mut guard = DbGuard::new(options);
        guard.track(name.clone());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create the test database");
        let db_url = {
            let opts = PgConnectOptions::from_str(&url).unwrap();
            opts.database(&name).to_url_lossy().to_string()
        };
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect(&db_url)
            .await
            .expect("connect to test db");
        Self {
            admin,
            pool,
            name,
            guard,
        }
    }

    fn url(&self) -> String {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        options.database(&self.name).to_url_lossy().to_string()
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(BIN)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", "/tmp")
            .env("DATABASE_URL", self.url())
            .env("ACHILLES_WEB_ORIGIN", WEB_ORIGIN)
            .env("ACHILLES_ENV", "development")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("spawn achilles-server")
    }

    async fn finish(self) {
        self.pool.close().await;
        self.admin.close().await;
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("reconnect to TEST_DATABASE_URL");
        let mut guard = self.guard;
        let failures = guard.drop_all(&admin).await;
        guard.disarm();
        admin.close().await;
        assert!(
            failures.is_empty(),
            "drop test db {}: {failures:?}",
            self.name
        );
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
    ) -> achilles_notify::BoxFuture<'a, Result<Vec<bool>, achilles_notify::SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}

fn build_router_for_test(
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    media: Option<Arc<dyn MediaPlane>>,
) -> Router {
    let mut capabilities: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
    if media.is_some() {
        capabilities.push("meetings".to_owned());
    }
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
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm));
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
    let meetings = MeetingsState::new(
        auth.clone(),
        pool.clone(),
        Arc::clone(&perm),
        media.clone(),
        "ws://127.0.0.1:7880",
    );
    let calls = CallsState::new(
        auth,
        Arc::new(CallService::new(
            pool.clone(),
            perm,
            media.clone(),
            Arc::new(Notify::new()),
            Arc::new(achilles_message::CardRegistry::with_builtins()),
        )),
        media,
    );
    let webhook = LiveKitWebhookState::new(pool, None);
    build_app_with_meetings(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
        ws,
        chat,
        notifications,
        meetings,
        calls,
        webhook,
        achilles_core::config::AppEnv::Test,
        None,
    )
}

#[tokio::test]
async fn seed_dev_meetings_is_created_once_and_idempotent() {
    let db = TestDb::new().await;
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0));

    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join(SOURCE_FIXTURES);
    let fixtures_str = fixtures.to_str().unwrap();

    let first = db.run(&["seed-dev", fixtures_str]);
    assert_eq!(
        first.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );

    let meeting_count: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(meeting_count, 6);

    let row = sqlx::query("SELECT title, kind, status FROM meetings WHERE id = $1")
        .bind(uuid::uuid!("0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01"))
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(row.get::<String, _>("title"), "Weekly product sync");
    assert_eq!(row.get::<String, _>("kind"), "scheduled");
    assert_eq!(row.get::<String, _>("status"), "idle");

    let participant_count: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_participants")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(participant_count, 20);

    // Second run must be a no-op and not duplicate anything.
    let second = db.run(&["seed-dev", fixtures_str]);
    assert_eq!(
        second.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&second.stderr)
    );

    let meeting_count_after: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(meeting_count_after, 6);

    let participant_count_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_participants")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(participant_count_after, 20);

    db.finish().await;
}

#[tokio::test]
async fn authenticated_meetings_returns_503_without_media_and_me_reflects_media() {
    let db = TestDb::new().await;
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0));

    let auth_svc = Arc::new(AuthService::new(
        db.pool.clone(),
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
    let mut tx = db.pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        &auth_svc,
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
    let session = auth_svc
        .accept_invite(&token, "strong-password-1234", None, &client)
        .await
        .unwrap();
    let cookie = format!("achilles_session={}", session.token);

    // Without media plane: /v1/meetings -> 503 with Retry-After; /v1/auth/me omits "meetings".
    let app_no_media = build_router_for_test(db.pool.clone(), Arc::clone(&auth_svc), None);
    let res = app_no_media
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/meetings")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(res.headers().contains_key(header::RETRY_AFTER));
    let json: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(json["error"]["code"], "unavailable");

    let res = app_no_media
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/auth/me")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let me: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let caps = me["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(!caps.contains(&"meetings"));

    // With media plane: /v1/auth/me lists "meetings".
    let app_with_media = build_router_for_test(
        db.pool.clone(),
        auth_svc,
        Some(Arc::new(NoopMediaPlane::new(None))),
    );
    let res = app_with_media
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/auth/me")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let me: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let caps = me["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(caps.contains(&"meetings"));

    db.finish().await;
}
