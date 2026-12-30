#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Integration tests for PR 507 Work code-review fixes against real PostgreSQL and the
//! in-process Axum router. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, WebConfig};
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
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use pg::TestDb;
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";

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
    ) -> achilles_realtime::BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(HashSet::new()) })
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

pub(crate) struct Env {
    db: TestDb,
    pub(crate) pool: PgPool,
    pub(crate) perm: Arc<dyn PermissionService>,
    auth: Arc<AuthService>,
    pub(crate) app: Router,
    pub(crate) org_id: Uuid,
    pub(crate) owner: User,
}

#[derive(Clone)]
pub(crate) struct User {
    pub(crate) id: Uuid,
    pub(crate) cookie: String,
}

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

impl Env {
    pub(crate) async fn new() -> Self {
        Self::new_with_conference(false).await
    }

    pub(crate) async fn new_with_conference(conference_available: bool) -> Self {
        let db = TestDb::new().await;
        let pool = db.pool.clone();
        let auth = Arc::new(AuthService::new(
            pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let capabilities: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
        let auth_state = AuthState::new(
            Arc::clone(&auth),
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
        let mut org = OrgState::new(auth_state.clone(), pool.clone(), Arc::clone(&perm))
            .with_workspace_hooks(WorkspaceHooks::default());
        if conference_available {
            let provisioner = Arc::new(achilles_meetings::MeetingsConferenceProvisioner::new(
                pool.clone(),
                WEB_ORIGIN,
            ));
            org = org.with_conference(provisioner, true);
        }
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
        let ws = WsState::new(auth_state.clone(), gateway, tickets, Vec::new());
        let chat = ChatState::new(
            auth_state.clone(),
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
            auth_state.clone(),
            pool.clone(),
            registry,
            Arc::new(NoopPublisher),
        );
        let app = build_app_for_env(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            org,
            None,
            ws,
            chat,
            notifications,
            AppEnv::Test,
            None,
        );
        let mut tx = pool.begin().await.unwrap();
        let created = create_org_with_owner(
            &mut tx,
            &auth,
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
            .accept_invite(&token, PASSWORD, None, &client())
            .await
            .unwrap();
        Self {
            db,
            pool,
            perm,
            auth,
            app,
            org_id: session.me.organization.id,
            owner: User {
                id: session.me.user.id,
                cookie: format!("achilles_session={}", session.token),
            },
        }
    }

    pub(crate) async fn finish(self) {
        self.db.finish().await;
    }

    pub(crate) async fn create_other_org_owner(&self, name: &str, email: &str) -> (Uuid, User) {
        let mut tx = self.pool.begin().await.unwrap();
        let created = create_org_with_owner(
            &mut tx,
            &self.auth,
            OrgCreation::Bootstrap,
            Uuid::now_v7(),
            name,
            Uuid::now_v7(),
            email,
            name,
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
        let session = self
            .auth
            .accept_invite(&token, PASSWORD, None, &client())
            .await
            .unwrap();
        (
            session.me.organization.id,
            User {
                id: session.me.user.id,
                cookie: format!("achilles_session={}", session.token),
            },
        )
    }

    pub(crate) async fn invite(&self, email: &str, role: OrgRole) -> User {
        let mut tx = self.pool.begin().await.unwrap();
        let prepared = self
            .auth
            .prepare_invite(
                &mut tx,
                NewInvite {
                    org_id: self.org_id,
                    email: email.to_owned(),
                    display_name: email.to_owned(),
                    role,
                    invited_by: Some(self.owner.id),
                },
            )
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let token = prepared.link.rsplit_once("/invite/").unwrap().1;
        let session = self
            .auth
            .accept_invite(token, PASSWORD, None, &client())
            .await
            .unwrap();
        User {
            id: session.me.user.id,
            cookie: format!("achilles_session={}", session.token),
        }
    }

    pub(crate) async fn req(
        &self,
        user: &User,
        method: &str,
        uri: &str,
        body: Option<Value>,
        key: Option<&str>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::COOKIE, &user.cookie)
            .header(header::ORIGIN, WEB_ORIGIN);
        if method == "POST" || method == "PUT" || method == "PATCH" {
            let k = key
                .map(str::to_owned)
                .unwrap_or_else(|| Uuid::now_v7().to_string());
            builder = builder.header("idempotency-key", k);
        }
        let req = match body {
            Some(v) => builder
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(v.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        };
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, json)
    }

    pub(crate) async fn post(&self, user: &User, uri: &str, body: Value) -> (StatusCode, Value) {
        self.req(user, "POST", uri, Some(body), None).await
    }

    pub(crate) async fn get(&self, user: &User, uri: &str) -> (StatusCode, Value) {
        self.req(user, "GET", uri, None, None).await
    }

    pub(crate) async fn patch(&self, user: &User, uri: &str, body: Value) -> (StatusCode, Value) {
        self.req(user, "PATCH", uri, Some(body), None).await
    }

    pub(crate) async fn delete(&self, user: &User, uri: &str) -> (StatusCode, Value) {
        self.req(user, "DELETE", uri, None, None).await
    }
}

pub(crate) fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}
