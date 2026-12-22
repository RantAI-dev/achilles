//! The in-process router, an organization with its people, the HTTP calls and the second
//! connection the race tests hold their locks on. The router stubs and the onboarding are those
//! of `idempotent_create_pg.rs`.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_notify::{
    NotificationEvent, NotificationPublisher, NotificationRegistry, NotificationSource,
};
use achilles_perm::PgPermissionService;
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
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::postgres::PgConnectOptions;
use sqlx::{Connection, PgConnection};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

use super::pg;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";

/// Text that must never reach an event payload or the audit log.
pub const BODY_MARKER: &str = "marker-body-7f3a";
pub const QUOTE_MARKER: &str = "marker-quote-7f3a";

/// A Yjs v1 relative position naming item (client 1, clock 0): bytes 00 01 00 00. The server
/// does not check that the item exists.
const ANCHOR: &str = "AAEAAA==";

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

fn build_router_for_test(pool: sqlx::PgPool, auth_svc: Arc<AuthService>) -> Router {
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
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm));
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
        None,
        ws,
        chat,
        notifications,
        AppEnv::Test,
        None,
    )
}

fn auth_service_for(pool: &sqlx::PgPool) -> Arc<AuthService> {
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

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

async fn invite_cookie(
    pool: &sqlx::PgPool,
    auth: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
    role: OrgRole,
) -> Person {
    let mut tx = pool.begin().await.unwrap();
    let prepared = auth
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: email.to_owned(),
                display_name: email.to_owned(),
                role,
                invited_by: Some(invited_by),
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let token = prepared.link.rsplit_once("/invite/").unwrap().1;
    let session = auth
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .unwrap();
    Person {
        id: session.me.user.id,
        cookie: format!("achilles_session={}", session.token),
    }
}

pub struct Person {
    pub id: Uuid,
    pub cookie: String,
}

pub struct World {
    pub db: pg::TestDb,
    pub org_id: Uuid,
    pub owner: Person,
    auth: Arc<AuthService>,
    app: Router,
}

#[derive(Clone, Copy)]
pub struct Thread {
    pub id: Uuid,
    pub root_id: Uuid,
}

/// One HTTP request, owned so it can run on its own task.
pub struct Call {
    cookie: String,
    method: &'static str,
    uri: String,
    body: Option<Value>,
}

pub fn call(who: &Person, method: &'static str, uri: String, body: Option<Value>) -> Call {
    Call {
        cookie: who.cookie.clone(),
        method,
        uri,
        body,
    }
}

async fn send(app: Router, request: Call) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(request.method)
        .uri(&request.uri)
        .header(header::COOKIE, &request.cookie)
        .header(header::ORIGIN, WEB_ORIGIN);
    let body = match request.body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    let res = app.oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, json)
}

pub fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_default()
}

pub fn id_of(value: &Value) -> Uuid {
    value["id"].as_str().unwrap().parse().unwrap()
}

/// No trailing slash in this literal: `rust_reads_test.sh` reads a slash after `docs` as a read
/// of the repository's `docs/` directory.
const DOCS: &str = "/v1/docs";

pub fn threads_uri(asset: Uuid) -> String {
    format!("{DOCS}/{asset}/comment-threads")
}

pub fn thread_uri(asset: Uuid, thread: Uuid) -> String {
    format!("{DOCS}/{asset}/comment-threads/{thread}")
}

pub fn replies_uri(asset: Uuid, thread: Uuid) -> String {
    format!("{DOCS}/{asset}/comment-threads/{thread}/comments")
}

pub fn comment_uri(asset: Uuid, comment: Uuid) -> String {
    format!("{DOCS}/{asset}/comments/{comment}")
}

pub fn candidates_uri(asset: Uuid) -> String {
    format!("{DOCS}/{asset}/mention-candidates")
}

pub fn mentions_uri(asset: Uuid) -> String {
    format!("{DOCS}/{asset}/mentions")
}

pub fn thread_body(mentions: &[Uuid]) -> Value {
    json!({
        "anchor": { "start": ANCHOR, "end": ANCHOR },
        "generation": 1,
        "quotedText": QUOTE_MARKER,
        "body": BODY_MARKER,
        "mentionUserIds": mentions,
    })
}

pub fn reply_body() -> Value {
    json!({ "body": BODY_MARKER })
}

impl World {
    pub async fn new() -> Self {
        let db = pg::TestDb::new().await;
        let auth = auth_service_for(&db.pool);
        let mut tx = db.pool.begin().await.unwrap();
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
        let app = build_router_for_test(db.pool.clone(), auth.clone());
        Self {
            org_id: session.me.organization.id,
            owner: Person {
                id: session.me.user.id,
                cookie: format!("achilles_session={}", session.token),
            },
            db,
            auth,
            app,
        }
    }

    pub async fn finish(self) {
        self.db.finish().await;
    }

    pub async fn member(&self, email: &str) -> Person {
        self.invited(email, OrgRole::Member).await
    }

    pub async fn guest(&self, email: &str) -> Person {
        self.invited(email, OrgRole::Guest).await
    }

    async fn invited(&self, email: &str, role: OrgRole) -> Person {
        invite_cookie(
            &self.db.pool,
            &self.auth,
            self.org_id,
            self.owner.id,
            email,
            role,
        )
        .await
    }

    pub async fn send(&self, request: Call) -> (StatusCode, Value) {
        send(self.app.clone(), request).await
    }

    /// Sends and requires `status`.
    pub async fn ok(&self, request: Call, status: StatusCode) -> Value {
        let what = format!("{} {}", request.method, request.uri);
        let (got, body) = self.send(request).await;
        assert_eq!(got, status, "{what}: {body}");
        body
    }

    /// A document the owner creates, in My Drive or in a Space.
    pub async fn doc(&self, space: Option<Uuid>) -> Uuid {
        let mut body = json!({ "kind": "doc", "title": "Launch plan" });
        if let Some(space) = space {
            body["spaceId"] = json!(space);
        }
        let uri = "/v1/workspace/assets".to_owned();
        let made = self
            .ok(
                call(&self.owner, "POST", uri, Some(body)),
                StatusCode::CREATED,
            )
            .await;
        id_of(&made)
    }

    pub async fn grant(&self, asset: Uuid, email: &str, role: &str) {
        let uri = format!("/v1/workspace/assets/{asset}/grants");
        let body = json!({ "email": email, "role": role });
        self.ok(
            call(&self.owner, "POST", uri, Some(body)),
            StatusCode::CREATED,
        )
        .await;
    }

    pub async fn thread(&self, who: &Person, asset: Uuid, mentions: &[Uuid]) -> Thread {
        let request = call(who, "POST", threads_uri(asset), Some(thread_body(mentions)));
        let made = self.ok(request, StatusCode::CREATED).await;
        Thread {
            id: id_of(&made),
            root_id: id_of(&made["rootComment"]),
        }
    }

    pub async fn reply(&self, who: &Person, asset: Uuid, thread: Uuid) -> Uuid {
        let request = call(who, "POST", replies_uri(asset, thread), Some(reply_body()));
        id_of(&self.ok(request, StatusCode::CREATED).await)
    }

    pub async fn count(&self, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(&self.db.pool)
            .await
            .unwrap()
    }

    pub async fn comments_of(&self, asset: Uuid) -> i64 {
        self.count(
            "SELECT count(*) FROM doc_comments WHERE asset_id = $1",
            asset,
        )
        .await
    }

    pub async fn threads_of(&self, asset: Uuid) -> i64 {
        self.count(
            "SELECT count(*) FROM doc_comment_threads WHERE asset_id = $1",
            asset,
        )
        .await
    }

    /// The payloads of one event type, as text.
    pub async fn payloads(&self, event_type: &str) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT payload::text FROM outbox_events WHERE org_id = $1 AND event_type = $2 ORDER BY id",
        )
        .bind(self.org_id)
        .bind(event_type)
        .fetch_all(&self.db.pool)
        .await
        .unwrap()
    }

    /// A second connection with an open transaction: the writer a request has to wait for.
    pub async fn writer(&self) -> PgConnection {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url)
            .unwrap()
            .database(self.db.db_name());
        let mut conn = PgConnection::connect_with(&options).await.unwrap();
        sqlx::query("BEGIN").execute(&mut conn).await.unwrap();
        conn
    }

    /// Sends `request` while `writer` holds its locks, commits `writer` once PostgreSQL reports
    /// the request waiting behind it, and returns the answer. A request that answers without
    /// waiting fails the test.
    pub async fn behind(&self, mut writer: PgConnection, request: Call) -> (StatusCode, Value) {
        let writer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut writer)
            .await
            .unwrap();
        let task = tokio::spawn(send(self.app.clone(), request));
        // Under the request's 5 s lock wait, so a late commit is a failure here and not a 503.
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                 WHERE $1 = ANY (pg_blocking_pids(pid)))",
            )
            .bind(writer_pid)
            .fetch_one(&self.db.pool)
            .await
            .unwrap();
            if waiting {
                break;
            }
            if task.is_finished() {
                let (status, body) = task.await.unwrap();
                panic!("answered without waiting for the writer: {status} {body}");
            }
            assert!(
                Instant::now() < deadline,
                "the request neither answered nor waited for the writer"
            );
        }
        sqlx::query("COMMIT").execute(&mut writer).await.unwrap();
        task.await.unwrap()
    }
}
