#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Router-level tests for `/v1/conversations*`: session auth, Origin guard, and 64 KiB body limit.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_core::config::{DbConfig, WebConfig};
use achilles_db::Db;
use achilles_perm::PgPermissionService;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::TicketSettings;
use achilles_server::{
    AppState, AuthState, ChatState, OrgState, ProbeError, ReadinessProbe, WsState,
    build_app_with_chat,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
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

fn test_chat_app() -> Router {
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
    let ws = WsState::new(auth, gateway, tickets, vec![WEB_ORIGIN.to_owned()]);
    build_app_with_chat(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
        ws,
        chat,
    )
}

#[tokio::test]
async fn all_chat_routes_require_session_before_503_or_path_validation() {
    let app = test_chat_app();
    let id = Uuid::now_v7();
    for (method, path) in [
        ("GET", "/v1/conversations".to_owned()),
        ("POST", "/v1/conversations".to_owned()),
        ("GET", "/v1/conversations/not-a-uuid".to_owned()),
        ("GET", format!("/v1/conversations/{id}/members")),
        ("POST", format!("/v1/conversations/{id}/members")),
        ("POST", format!("/v1/conversations/{id}/leave")),
        ("GET", format!("/v1/conversations/{id}/messages")),
        ("POST", format!("/v1/conversations/{id}/messages")),
        ("GET", format!("/v1/conversations/{id}/messages/{id}")),
        (
            "GET",
            format!("/v1/conversations/{id}/messages/{id}/replies"),
        ),
        (
            "PUT",
            format!("/v1/conversations/{id}/messages/{id}/reactions/%F0%9F%91%8D"),
        ),
        (
            "DELETE",
            format!("/v1/conversations/{id}/messages/{id}/reactions/%F0%9F%91%8D"),
        ),
        ("PUT", format!("/v1/conversations/{id}/messages/{id}/pin")),
        (
            "DELETE",
            format!("/v1/conversations/{id}/messages/{id}/pin"),
        ),
        ("GET", format!("/v1/conversations/{id}/pins")),
        (
            "POST",
            format!("/v1/conversations/{id}/messages/{id}/buzzes"),
        ),
        (
            "GET",
            format!("/v1/conversations/{id}/messages/{id}/buzzes"),
        ),
        (
            "PUT",
            format!("/v1/conversations/{id}/messages/{id}/buzzes/ack"),
        ),
        ("GET", "/v1/buzzes".to_owned()),
        ("PUT", format!("/v1/conversations/{id}/read")),
        (
            "GET",
            "/v1/conversations/not-a-uuid/attachments/not-a-uuid/download".to_owned(),
        ),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(&path)
                    .header(header::ORIGIN, WEB_ORIGIN)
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

#[tokio::test]
async fn mutating_chat_routes_sit_behind_origin_guard() {
    let app = test_chat_app();
    let id = Uuid::now_v7();
    for (method, path) in [
        ("POST", "/v1/conversations".to_owned()),
        ("POST", format!("/v1/conversations/{id}/members")),
        ("POST", format!("/v1/conversations/{id}/leave")),
        ("POST", format!("/v1/conversations/{id}/messages")),
        (
            "PUT",
            format!("/v1/conversations/{id}/messages/{id}/reactions/%F0%9F%91%8D"),
        ),
        (
            "DELETE",
            format!("/v1/conversations/{id}/messages/{id}/reactions/%F0%9F%91%8D"),
        ),
        ("PUT", format!("/v1/conversations/{id}/messages/{id}/pin")),
        (
            "DELETE",
            format!("/v1/conversations/{id}/messages/{id}/pin"),
        ),
        (
            "POST",
            format!("/v1/conversations/{id}/messages/{id}/buzzes"),
        ),
        (
            "PUT",
            format!("/v1/conversations/{id}/messages/{id}/buzzes/ack"),
        ),
        ("PUT", format!("/v1/conversations/{id}/read")),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(&path)
                    .header(header::COOKIE, "achilles_session=x")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "{method} {path}");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            json["error"]["code"], "permission_denied",
            "{method} {path}"
        );
    }
}
