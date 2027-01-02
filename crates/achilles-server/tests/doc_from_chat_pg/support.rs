//! The in-process router as the booted server builds it (chat, Workspace, documents and the chat
//! membership hook), an object store that only answers `head` unless a suite brings its own, and
//! the second connection the races hold their locks on. Shared with the export suites. Written
//! before the build.

#![allow(dead_code, reason = "each suite uses its own part")]

use std::cell::RefCell;
use std::future::Future;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_blobs::{BlobService, BoxFuture, ObjectStore, StoreError, VerifiedObject};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::s3_config::S3Config;
use achilles_meetings::calls::CallService;
use achilles_notify::{NotificationEvent, NotificationPublisher, NotificationRegistry};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::crdt::boot;
use achilles_server::office::exports::ExportServices;
use achilles_server::storage_boot::{
    quota_contributors, workspace_hooks_for_test as workspace_hooks,
};
use achilles_server::{
    AppState, AuthState, CAPABILITIES, CallsState, ChatState, LiveKitWebhookState, MeetingsState,
    NotificationsState, OrgState, ProbeError, ReadinessProbe, WsState,
    build_app_with_meetings_and_crdt,
};
use achilles_workspace::WorkspaceService;
use achilles_workspace::storage::PgBlobQuotaGuard;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;

use super::pg;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";
const LIMIT: u64 = 1 << 30;
pub const BLOB_SIZE: i64 = 4096;
// A prefix of its own: a literal starting at the docs folder reads as a repository path to the gate.
pub const DOCS: &str = "/v1/docs";

thread_local! {
    /// The log of this thread while a test reads it; `None` keeps nothing.
    static LOG: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
}

struct ThreadLog;

impl Write for ThreadLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        LOG.with_borrow_mut(|log| {
            if let Some(log) = log {
                log.extend_from_slice(bytes);
            }
        });
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// One subscriber for the whole binary: a scoped one loses events, because `tracing` caches a
/// callsite's interest as judged by whichever thread reaches it first.
fn install_log() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_writer(|| ThreadLog)
            .finish();
        tracing::subscriber::set_global_default(subscriber).unwrap();
    });
}

/// `work` and what this thread logs while it runs.
pub async fn logged<T>(work: impl Future<Output = T>) -> (T, String) {
    LOG.set(Some(Vec::new()));
    let out = work.await;
    let log = LOG.take().unwrap_or_default();
    (out, String::from_utf8(log).unwrap())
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

/// Every seeded object exists; nothing here reads or writes its bytes.
struct HeadStore;
impl ObjectStore for HeadStore {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(u64::try_from(BLOB_SIZE).ok()) })
    }
    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }
}

fn s3_config() -> S3Config {
    S3Config {
        endpoint: "http://s3.internal:8333".to_owned(),
        public_endpoint: "https://blobs.example.test".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    }
}

/// Makes the export services from what the router is built with.
pub trait ExportWiring:
    FnOnce(PgPool, Arc<BlobService>, Arc<dyn PermissionService>) -> Option<ExportServices>
{
}

impl<F> ExportWiring for F where
    F: FnOnce(PgPool, Arc<BlobService>, Arc<dyn PermissionService>) -> Option<ExportServices>
{
}

fn app(
    pool: &PgPool,
    auth_svc: Arc<AuthService>,
    store: Arc<dyn ObjectStore>,
    exports: impl ExportWiring,
) -> (Router, boot::CrdtBoot) {
    let web = WebConfig {
        cors_allowed_origins: Vec::new(),
        web_origin: WEB_ORIGIN.to_owned(),
        trusted_proxies: Vec::new(),
    };
    let capabilities: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
    let auth = AuthState::new(auth_svc, web, false, Duration::from_secs(3600))
        .with_capabilities(capabilities);
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let services_perm = Arc::clone(&perm);
    let hooks = workspace_hooks(LIMIT, &quota_contributors()).unwrap();
    let notify = Arc::new(Notify::new());
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm))
        .with_workspace_hooks(workspace_hooks(LIMIT, &quota_contributors()).unwrap())
        .with_membership_hook(Arc::new(achilles_message::ChatMembershipHook::with_wake(
            Arc::clone(&notify),
        )));
    let guard = Arc::new(PgBlobQuotaGuard::new(LIMIT, quota_contributors()));
    let blobs = BlobService::new(pool.clone(), Arc::clone(&perm), store, s3_config())
        .with_quota_guard(guard);
    let blobs = Arc::new(blobs);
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
    let boot = boot::build(
        pool.clone(),
        WorkspaceService::new(pool.clone(), Arc::clone(&perm), hooks.clone()),
        &hooks,
        Arc::clone(&notify),
        Arc::clone(&tickets),
        Arc::clone(&gateway),
        auth.clone(),
        vec![WEB_ORIGIN.to_owned()],
        1_048_576,
        Duration::from_secs(10),
    )
    .unwrap();
    let chat = ChatState::new(
        auth.clone(),
        pool.clone(),
        Arc::clone(&perm),
        Arc::clone(&notify),
        Some(Arc::clone(&blobs)),
    );
    let notifications = NotificationsState::new(
        auth.clone(),
        pool.clone(),
        Arc::new(NotificationRegistry::new()),
        Arc::new(NoopPublisher),
    );
    let cards = Arc::new(achilles_message::CardRegistry::with_builtins());
    let calls = CallService::new(
        pool.clone(),
        Arc::clone(&perm),
        None,
        Arc::clone(&notify),
        cards,
    );
    let router = build_app_with_meetings_and_crdt(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        Some(Arc::clone(&blobs)),
        WsState::new(auth.clone(), gateway, tickets, Vec::new()),
        chat,
        notifications,
        MeetingsState::new(auth.clone(), pool.clone(), perm, None, ""),
        CallsState::new(auth, Arc::new(calls), None),
        LiveKitWebhookState::new(pool.clone(), None),
        AppEnv::Test,
        None,
        Some(boot.state.clone().with_office_exports(exports(
            pool.clone(),
            Arc::clone(&blobs),
            Arc::clone(&services_perm),
        ))),
    );
    (router, boot)
}

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

pub struct Person {
    pub id: Uuid,
    pub cookie: String,
}

/// One HTTP request, owned so it can run on its own task.
pub struct Call {
    cookie: String,
    method: &'static str,
    uri: String,
    body: Option<Value>,
    key: Option<&'static str>,
}

pub fn call(who: &Person, method: &'static str, uri: String, body: Option<Value>) -> Call {
    Call {
        cookie: who.cookie.clone(),
        method,
        uri,
        body,
        key: None,
    }
}

pub fn create_doc(who: &Person, chat: Uuid, title: &str) -> Call {
    let uri = format!("/v1/conversations/{chat}/docs");
    call(who, "POST", uri, Some(json!({ "title": title })))
}

pub fn comment(who: &Person, asset: Uuid) -> Call {
    let body = json!({
        "anchor": { "start": "AAEAAA==", "end": "AAEAAA==" },
        "generation": 1,
        "quotedText": "launch",
        "body": "Please check this date",
    });
    let uri = format!("{DOCS}/{asset}/comment-threads");
    call(who, "POST", uri, Some(body))
}

impl Call {
    pub fn keyed(mut self, key: &'static str) -> Self {
        self.key = Some(key);
        self
    }

    pub fn request(&self) -> Request<Body> {
        let mut builder = Request::builder()
            .method(self.method)
            .uri(&self.uri)
            .header(header::COOKIE, &self.cookie)
            .header(header::ORIGIN, WEB_ORIGIN);
        if let Some(key) = self.key {
            builder = builder.header("idempotency-key", key);
        }
        let body = match &self.body {
            Some(value) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(value.to_string())
            }
            None => Body::empty(),
        };
        builder.body(body).unwrap()
    }
}

async fn send(app: Router, request: Call) -> (StatusCode, Value) {
    let res = app.oneshot(request.request()).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

pub fn id_of(value: &Value) -> Uuid {
    value.as_str().unwrap().parse().unwrap()
}

/// A new organization and its owner, signed in.
async fn org_with_owner(
    pool: &PgPool,
    auth: &AuthService,
    kind: OrgCreation,
    domain: &str,
) -> (Uuid, Person) {
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        auth,
        kind,
        Uuid::now_v7(),
        domain,
        Uuid::now_v7(),
        &format!("owner@{domain}.test"),
        "Rina Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = created.link.rsplit_once("/invite/").unwrap().1;
    let session = auth
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .unwrap();
    let owner = Person {
        id: session.me.user.id,
        cookie: format!("achilles_session={}", session.token),
    };
    (session.me.organization.id, owner)
}

pub struct World {
    pub db: pg::TestDb,
    /// Wider than `db.pool`: a race holds two requests, a lock and the watcher at once.
    pub pool: PgPool,
    pub org_id: Uuid,
    /// The org's owner.
    pub owner: Person,
    pub app: Router,
    pub boot: boot::CrdtBoot,
    auth: Arc<AuthService>,
}

impl World {
    pub async fn new() -> Self {
        Self::with_services(Arc::new(HeadStore), |_, _, _| None).await
    }

    /// A world whose blobs live in `store`, with the Office export services `exports` makes.
    pub async fn with_services(store: Arc<dyn ObjectStore>, exports: impl ExportWiring) -> Self {
        install_log();
        let db = pg::TestDb::new().await;
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url)
            .unwrap()
            .database(db.db_name());
        let pool = PgPoolOptions::new()
            .max_connections(12)
            .connect_with(options)
            .await
            .unwrap();
        let settings = AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        };
        let auth = Arc::new(AuthService::new(pool.clone(), Arc::new(LogOnly), settings));
        let (org_id, owner) = org_with_owner(&pool, &auth, OrgCreation::Bootstrap, "acme").await;
        let (app, boot) = app(&pool, Arc::clone(&auth), store, exports);
        Self {
            org_id,
            owner,
            db,
            pool,
            app,
            boot,
            auth,
        }
    }

    /// The signed-in owner of a second organization in the same database.
    pub async fn outsider(&self) -> Person {
        org_with_owner(&self.pool, &self.auth, OrgCreation::Seed, "other")
            .await
            .1
    }

    pub async fn finish(self) {
        self.boot.drain_after_gateway().await;
        self.pool.close().await;
        self.db.finish().await;
    }

    pub async fn person(&self, name: &str, role: OrgRole) -> Person {
        let mut tx = self.pool.begin().await.unwrap();
        let invite = NewInvite {
            org_id: self.org_id,
            email: format!("{name}@acme.test"),
            display_name: name.to_owned(),
            role,
            invited_by: Some(self.owner.id),
        };
        let prepared = self.auth.prepare_invite(&mut tx, invite).await.unwrap();
        tx.commit().await.unwrap();
        let token = prepared.link.rsplit_once("/invite/").unwrap().1;
        let session = self
            .auth
            .accept_invite(token, PASSWORD, None, &client())
            .await
            .unwrap();
        Person {
            id: session.me.user.id,
            cookie: format!("achilles_session={}", session.token),
        }
    }

    pub async fn member(&self, name: &str) -> Person {
        self.person(name, OrgRole::Member).await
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

    pub async fn channel(&self, who: &Person, name: &str, members: &[&Person]) -> Uuid {
        let ids: Vec<Uuid> = members.iter().map(|m| m.id).collect();
        let body = json!({ "kind": "channel", "name": name, "memberIds": ids });
        let request = call(who, "POST", "/v1/conversations".to_owned(), Some(body));
        id_of(&self.ok(request, StatusCode::CREATED).await["id"])
    }

    /// A Doc `who` creates from `chat`.
    pub async fn doc_from(&self, who: &Person, chat: Uuid, title: &str) -> Uuid {
        let request = create_doc(who, chat, title);
        id_of(&self.ok(request, StatusCode::CREATED).await["asset"]["id"])
    }

    /// An asset `who` creates in My Drive.
    pub async fn asset(&self, who: &Person, kind: &str, title: &str) -> Uuid {
        let body = json!({ "kind": kind, "title": title });
        let uri = "/v1/workspace/assets".to_owned();
        let request = call(who, "POST", uri, Some(body));
        id_of(&self.ok(request, StatusCode::CREATED).await["id"])
    }

    /// Runs `sql` with `ids` bound in order and returns how many rows it touched.
    pub async fn exec(&self, sql: &'static str, ids: &[Uuid]) -> u64 {
        exec(&mut self.pool.acquire().await.unwrap(), sql, ids).await
    }

    pub async fn count(&self, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    /// A ready PNG another person owns, registered in `asset`: the source of a paste.
    pub async fn registered_image(&self, asset: Uuid, uploader: Uuid) -> Uuid {
        let blob = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO blobs (id, org_id, sha256, size, content_type, detected_type, filename, \
             status, uploaded_by, storage_key, expires_at, uploaded_at) \
             VALUES ($1, $2, $3, $4, 'image/png', 'image/png', 'site-plan.png', 'ready', $5, $6, \
             now() + interval '1 hour', now())",
        )
        .bind(blob)
        .bind(self.org_id)
        .bind(vec![0_u8; 32])
        .bind(BLOB_SIZE)
        .bind(uploader)
        .bind(format!("blobs/{}/{blob}", self.org_id))
        .execute(&self.pool)
        .await
        .unwrap();
        let sql = "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
                   VALUES ($1, $2, $3, 640, 480)";
        self.exec(sql, &[self.org_id, asset, blob]).await;
        blob
    }

    /// A second connection with an open transaction, and its backend's pid.
    pub async fn holder(&self) -> (PgConnection, i32) {
        let options = (*self.pool.connect_options()).clone();
        let mut conn = PgConnection::connect_with(&options).await.unwrap();
        sqlx::query("BEGIN").execute(&mut conn).await.unwrap();
        let pid = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut conn)
            .await
            .unwrap();
        (conn, pid)
    }

    /// The pid PostgreSQL reports waiting behind `pid`. `task` finishing first never waited.
    pub async fn blocked_by<T>(&self, pid: i32, task: &JoinHandle<T>) -> i32 {
        let sql = "SELECT pid FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)) LIMIT 1";
        // Under the request's 5 s lock wait, so a late commit is a failure here and not a 503.
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let waiting: Option<i32> = sqlx::query_scalar(sql)
                .bind(pid)
                .fetch_optional(&self.pool)
                .await
                .unwrap();
            if let Some(waiting) = waiting {
                return waiting;
            }
            assert!(!task.is_finished(), "finished without waiting for {pid}");
            assert!(Instant::now() < deadline, "nothing waited for {pid}");
        }
    }

    /// Sends `request` on its own task and returns once it waits behind `pid`.
    pub async fn behind(&self, pid: i32, request: Call) -> (i32, JoinHandle<(StatusCode, Value)>) {
        let task = tokio::spawn(send(self.app.clone(), request));
        let waiting = self.blocked_by(pid, &task).await;
        (waiting, task)
    }
}

pub async fn exec(conn: &mut PgConnection, sql: &'static str, ids: &[Uuid]) -> u64 {
    let mut query = sqlx::query(sql);
    for id in ids {
        query = query.bind(*id);
    }
    query.execute(conn).await.unwrap().rows_affected()
}

pub async fn commit(mut holder: PgConnection) {
    sqlx::query("COMMIT").execute(&mut holder).await.unwrap();
}
