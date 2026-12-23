//! The same database behind a server that has no object storage. The router of `world` always
//! has one, so this one is built here.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly, SessionContext};
use achilles_blobs::BoxFuture;
use achilles_core::config::WebConfig;
use achilles_notify::{NotificationEvent, NotificationPublisher, NotificationRegistry};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::{
    AppState, AuthState, ChatState, NotificationsState, OrgState, ProbeError, ReadinessProbe,
    WsState, build_app_with_notifications,
};
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;
use uuid::Uuid;

use crate::world::{Person, Reply, World};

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
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(HashSet::new()) })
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

/// One request of `who`, whose session is a row of the shared database.
pub async fn send(
    world: &World,
    who: &Person,
    method: &str,
    uri: String,
    body: Option<Value>,
) -> Reply {
    let pool = world.pool.clone();
    let settings = AuthSettings {
        web_origin: WEB_ORIGIN.to_owned(),
        session_ttl: Duration::from_secs(3600),
        session_idle_timeout: Duration::from_secs(1800),
    };
    let auth = AuthService::new(pool.clone(), Arc::new(LogOnly), settings);
    let web = WebConfig {
        cors_allowed_origins: Vec::new(),
        web_origin: WEB_ORIGIN.to_owned(),
        trusted_proxies: Vec::new(),
    };
    let auth = AuthState::new(Arc::new(auth), web, true, Duration::from_secs(3600));
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let org = OrgState::new(auth.clone(), pool.clone(), perm.clone());
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let gateway = Gateway::new(
        GatewaySettings::default(),
        Arc::clone(&tickets),
        Arc::new(DenySessions),
        Arc::new(NoVisibility),
        Arc::new(BroadcastBus::new(8)),
    );
    let ws = WsState::new(auth.clone(), gateway, tickets, Vec::new());
    let wake = Arc::new(tokio::sync::Notify::new());
    let chat = ChatState::new(auth.clone(), pool.clone(), perm, wake, None);
    let notifications = NotificationsState::new(
        auth,
        pool,
        Arc::new(NotificationRegistry::new()),
        Arc::new(NullPublisher),
    );
    let app = build_app_with_notifications(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
        ws,
        chat,
        notifications,
    );
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::COOKIE, &who.cookie)
        .header(header::ORIGIN, WEB_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.map_or_else(Body::empty, |value| Body::from(value.to_string())))
        .unwrap();
    let res = app.oneshot(request).await.unwrap();
    let status: StatusCode = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
