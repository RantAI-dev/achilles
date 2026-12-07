#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Router-level tests for `/v1/calls*` (401 without a session) and OpenAPI schema checks.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_core::config::{AppEnv, DbConfig, WebConfig};
use achilles_db::Db;
use achilles_meetings::calls::CallService;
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
    AppState, AuthState, CallsState, ChatState, LiveKitWebhookState, MeetingsState,
    NotificationsState, OrgState, ProbeError, ReadinessProbe, WsState, build_app_with_meetings,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::Value;
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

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

fn build_test_app() -> Router {
    let db = Db::connect_lazy(&DbConfig {
        url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
        max_connections: 1,
        acquire_timeout: Duration::from_millis(100),
    })
    .unwrap();
    let pool = db.pool().clone();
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
    let meetings = MeetingsState::new(auth.clone(), pool.clone(), Arc::clone(&perm), None, "");
    let calls = CallsState::new(
        auth,
        Arc::new(CallService::new(
            pool.clone(),
            perm,
            None,
            Arc::new(Notify::new()),
            Arc::new(achilles_message::CardRegistry::with_builtins()),
        )),
        None,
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
        AppEnv::Production,
        None,
    )
}

#[tokio::test]
async fn calls_routes_require_session_before_503_or_path_id() {
    let app = build_test_app();
    for (method, path) in [
        ("POST", "/v1/calls"),
        ("GET", "/v1/calls/active"),
        ("GET", "/v1/calls/not-a-uuid"),
        ("POST", "/v1/calls/not-a-uuid/accept"),
        ("POST", "/v1/calls/not-a-uuid/decline"),
        ("POST", "/v1/calls/not-a-uuid/cancel"),
        ("POST", "/v1/calls/not-a-uuid/leave"),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("origin", WEB_ORIGIN)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "{method} {path}");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["error"]["code"], "unauthenticated", "{method} {path}");
    }
}

#[test]
fn openapi_documents_calls_and_chat_active_call() {
    let doc: Value = serde_json::from_str(&achilles_server::openapi::spec_json().unwrap()).unwrap();
    let paths = &doc["paths"];
    assert!(paths["/v1/calls"]["post"]["responses"]["201"].is_object());
    assert!(paths["/v1/calls/active"]["get"]["responses"]["200"].is_object());
    assert!(paths["/v1/calls/{id}"]["get"]["responses"]["200"].is_object());
    assert!(paths["/v1/calls/{id}/accept"]["post"]["responses"]["200"].is_object());
    assert!(paths["/v1/calls/{id}/decline"]["post"]["responses"]["200"].is_object());
    assert!(paths["/v1/calls/{id}/cancel"]["post"]["responses"]["200"].is_object());
    assert!(paths["/v1/calls/{id}/leave"]["post"]["responses"]["200"].is_object());

    let schemas = &doc["components"]["schemas"];
    for name in [
        "CallResponse",
        "CallParticipantResponse",
        "ActiveCallListResponse",
        "ActiveCallSummaryResponse",
        "StartCallRequest",
        "AcceptCallRequest",
    ] {
        assert!(schemas[name].is_object(), "missing schema {name}");
    }
    let conv_props = &schemas["ConversationResponse"]["properties"];
    assert!(conv_props["activeCall"].is_object());
    let sys_props = &schemas["SystemInfo"]["properties"];
    assert!(sys_props["mediaKind"].is_object());
    assert!(sys_props["durationSeconds"].is_object());
}
