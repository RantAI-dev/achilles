#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Router-level tests for `/internal/test/scheduled-jobs/advance`:
//! mounted only under `AppEnv::Test`, 404 `not_found` otherwise, and 400 `invalid_request` on bad
//! bodies under `AppEnv::Test`.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_core::config::{AppEnv, DbConfig, WebConfig};
use achilles_db::Db;
use achilles_db::jobs::JobRegistry;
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
    AppState, AuthState, ChatState, NotificationsState, OrgState, ProbeError, ReadinessProbe,
    TestJobsState, WsState, build_app_for_env,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const ADVANCE_PATH: &str = "/internal/test/scheduled-jobs/advance";
const WEB_ORIGIN: &str = "http://web.allowed.test";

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

fn app_for(env: AppEnv) -> Router {
    let db = Db::connect_lazy(&DbConfig {
        url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
        max_connections: 1,
        acquire_timeout: Duration::from_millis(100),
    })
    .unwrap();
    let auth_svc = Arc::new(AuthService::new(
        db.pool().clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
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
    let auth = AuthState::new(
        auth_svc,
        WebConfig {
            cors_allowed_origins: Vec::new(),
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        },
        true,
        Duration::from_secs(3600),
    )
    .with_gateway(Arc::clone(&gateway));
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(db.pool().clone()));
    let org = OrgState::new(auth.clone(), db.pool().clone(), Arc::clone(&perm));
    let chat = ChatState::new(
        auth.clone(),
        db.pool().clone(),
        perm,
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
        db.pool().clone(),
        registry,
        Arc::new(NoopPublisher),
    );
    let ws = WsState::new(auth, gateway, tickets, vec![WEB_ORIGIN.to_owned()]);
    let test_jobs = Some(TestJobsState::new(
        db.pool().clone(),
        Arc::new(JobRegistry::new()),
        Arc::new(Notify::new()),
    ));
    build_app_for_env(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
        ws,
        chat,
        notifications,
        env,
        test_jobs,
    )
}

#[tokio::test]
async fn advance_route_is_not_found_outside_test_env() {
    let org_id = Uuid::now_v7();
    for env in [AppEnv::Production, AppEnv::Development, AppEnv::Staging] {
        let app = app_for(env);
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(ADVANCE_PATH)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({ "orgId": org_id }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "env = {env:?}");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "not_found", "env = {env:?}");
    }
}

#[tokio::test]
async fn advance_route_returns_invalid_request_on_bad_body_in_test_env() {
    let app = app_for(AppEnv::Test);
    let org_id = Uuid::now_v7();
    for payload in [
        json!({}),
        json!({ "orgId": "not-a-uuid" }),
        json!({ "orgId": org_id, "advanceSeconds": -1 }),
        json!({ "orgId": org_id, "advanceSeconds": 31_536_001 }),
        json!({ "orgId": org_id, "advanceSeconds": 1.5 }),
        json!({ "orgId": org_id, "advanceSeconds": "60" }),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(ADVANCE_PATH)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(payload.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{payload}");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "invalid_request", "{payload}");
    }
}
