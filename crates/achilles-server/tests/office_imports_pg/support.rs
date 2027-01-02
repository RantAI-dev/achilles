//! The world of one test: its database, its people and the in-process router with the booted
//! server's Workspace hooks and import service.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_blobs::{BlobQuotaGuard, BlobService};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::asset_kind::AssetKind;
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::s3_config::S3Config;
use achilles_crdt::CrdtStore;
use achilles_notify::{
    NotificationEvent, NotificationPublisher, NotificationRegistry, NotificationSource,
};
use achilles_office::{OfficeFormat, OfficeImporter, OfficeImporters, OfficeSemaphore};
use achilles_perm::PgPermissionService;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::office::{ImportChild, OfficeImports, OfficeImportsParts};
use achilles_server::storage_boot::{
    quota_contributors, workspace_hooks, workspace_hooks_for_test,
};
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use achilles_workspace::WorkspaceService;
use achilles_workspace::storage::{PgBlobQuotaGuard, PgUploadReservationReleaser};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

use super::fakes::{Deck, DeckImporter, FakeChild, MemStore, StubImporter};
use super::pg;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";
pub const LIMIT: u64 = 1_000_000;
pub const XLSX: &[u8] = b"PK\x03\x04 the office budget workbook";
pub const CSV: &[u8] = b"Item,Price\nPens,12\n";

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

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

#[derive(Clone)]
pub struct Person {
    pub id: Uuid,
    pub cookie: String,
}

pub struct World {
    pub db: pg::TestDb,
    pub pool: PgPool,
    pub org_id: Uuid,
    pub owner: Person,
    pub child: Arc<FakeChild>,
    pub imports: Arc<OfficeImports>,
    pub store: MemStore,
    auth: Arc<AuthService>,
    app: Router,
}

impl World {
    pub async fn new() -> Self {
        Self::build(LIMIT, None, false).await
    }

    /// A world whose hooks close the sheet kind: no start is accepted, and a job queued
    /// before the closing fails when the loop claims it.
    pub async fn closed() -> Self {
        Self::build(LIMIT, None, true).await
    }

    /// A world whose server also imports the pictures format of `deck` (as `pptx`), with a
    /// storage quota of `limit` bytes.
    pub async fn with_deck(limit: u64) -> (Self, Arc<Deck>) {
        let deck = Arc::new(Deck::default());
        (Self::build(limit, Some(deck.clone()), false).await, deck)
    }

    async fn build(limit: u64, deck: Option<Arc<Deck>>, closed: bool) -> Self {
        let db = pg::TestDb::new().await;
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options: PgConnectOptions = url.parse().unwrap();
        let pool = PgPoolOptions::new()
            .max_connections(10)
            .connect_with(options.database(db.db_name()))
            .await
            .unwrap();
        let settings = AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        };
        let auth = Arc::new(AuthService::new(pool.clone(), Arc::new(LogOnly), settings));
        let mut tx = pool.begin().await.unwrap();
        let created = create_org_with_owner(
            &mut tx,
            &auth,
            OrgCreation::Bootstrap,
            Uuid::now_v7(),
            "Sinar Abadi",
            Uuid::now_v7(),
            "rina.wijaya@sinar-abadi.test",
            "Rina Wijaya",
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
        let session = auth
            .accept_invite(&token, PASSWORD, None, &client())
            .await
            .unwrap();
        let store = MemStore::default();
        let child = Arc::new(FakeChild::default());
        let imports = match (&deck, closed) {
            (Some(deck), _) => {
                deck_service(pool.clone(), child.clone(), store.clone(), deck, limit)
            }
            (None, true) => service_closed(pool.clone(), child.clone(), store.clone()),
            (None, false) => import_service(pool.clone(), child.clone(), store.clone(), 2),
        };
        let app = router(pool.clone(), auth.clone(), store.clone(), imports.clone());
        Self {
            org_id: session.me.organization.id,
            owner: Person {
                id: session.me.user.id,
                cookie: format!("achilles_session={}", session.token),
            },
            db,
            pool,
            child,
            imports,
            store,
            auth,
            app,
        }
    }

    pub async fn finish(self) {
        self.pool.close().await;
        self.db.finish().await;
    }

    pub async fn member(&self, email: &str) -> Person {
        let mut tx = self.pool.begin().await.unwrap();
        let invite = NewInvite {
            org_id: self.org_id,
            email: email.to_owned(),
            display_name: email.to_owned(),
            role: OrgRole::Member,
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

    pub async fn request(
        &self,
        who: &Person,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        send(self.app.clone(), who.clone(), method, uri, body).await
    }

    /// The router, for a request on its own task.
    pub fn app(&self) -> Router {
        self.app.clone()
    }

    pub async fn start(&self, who: &Person, body: Value) -> (StatusCode, Value) {
        self.request(who, "POST", "/v1/office/imports", Some(body))
            .await
    }

    /// Starts an import of a new upload of `who` and returns the job's id.
    pub async fn queued(&self, who: &Person, space: Option<Uuid>) -> (Uuid, Uuid) {
        let blob = self.upload(who, "Office budget.xlsx", XLSX).await;
        let body = json!({ "blobId": blob, "format": "xlsx", "spaceId": space });
        let (status, job) = self.start(who, body).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{job}");
        (id_of(&job), blob)
    }

    /// A job row queued straight in SQL, as a start before the closing left it.
    pub async fn queued_direct(&self, who: &Person, blob: Uuid) -> Uuid {
        let job = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO office_import_jobs \
             (id, org_id, created_by, source_blob_id, format, target_space_id, status, \
              request_id, active_source_blob_id, title) \
             VALUES ($1, $2, $3, $4, 'xlsx', NULL, 'queued', $5, $4, 'Office budget')",
        )
        .bind(job)
        .bind(self.org_id)
        .bind(who.id)
        .bind(blob)
        .bind(format!("req-{job}"))
        .execute(&self.pool)
        .await
        .unwrap();
        job
    }

    pub async fn job(&self, who: &Person, job: Uuid) -> Value {
        let uri = format!("/v1/office/imports/{job}");
        let (status, body) = self.request(who, "GET", &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    pub async fn cancel(&self, who: &Person, job: Uuid) -> (StatusCode, Value) {
        let uri = format!("/v1/office/imports/{job}/cancel");
        self.request(who, "POST", &uri, None).await
    }

    pub async fn space(&self, name: &str, visibility: &str) -> Uuid {
        let body = json!({ "name": name, "visibility": visibility });
        let (status, space) = self
            .request(&self.owner, "POST", "/v1/workspace/spaces", Some(body))
            .await;
        assert_eq!(status, StatusCode::CREATED, "{space}");
        id_of(&space)
    }

    pub async fn space_role(&self, space: Uuid, who: &Person, role: &str) {
        let uri = format!("/v1/workspace/spaces/{space}/members/{}", who.id);
        let (status, body) = self
            .request(&self.owner, "PUT", &uri, Some(json!({ "role": role })))
            .await;
        assert!(status.is_success(), "{status}: {body}");
    }

    /// A ready upload of `who` with its reservation, as a finished upload leaves it.
    pub async fn upload(&self, who: &Person, filename: &str, bytes: &[u8]) -> Uuid {
        let blob = Uuid::now_v7();
        self.upload_under(blob, who, filename, bytes).await;
        blob
    }

    /// [`Self::upload`] with an id of the test's choosing.
    pub async fn upload_under(&self, blob: Uuid, who: &Person, filename: &str, bytes: &[u8]) {
        let size = i64::try_from(bytes.len()).unwrap();
        self.row_under(blob, who, filename, size).await;
        self.store
            .objects
            .lock()
            .unwrap()
            .insert(format!("blobs/{blob}"), bytes.to_vec());
        let mut tx = self.pool.begin().await.unwrap();
        guard()
            .reserve(&mut tx, self.org_id, blob, size, Duration::from_secs(3600))
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    /// The row alone, without an object or a reservation.
    pub async fn blob_row(&self, who: &Person, filename: &str, size: i64) -> Uuid {
        let blob = Uuid::now_v7();
        self.row_under(blob, who, filename, size).await;
        blob
    }

    async fn row_under(&self, blob: Uuid, who: &Person, filename: &str, size: i64) {
        sqlx::query(
            "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, uploaded_by, \
             status, storage_key, uploaded_at, expires_at) \
             VALUES ($1, $2, $3, $4, 'application/octet-stream', $5, $6, 'ready', $7, now(), \
             now() + interval '1 hour')",
        )
        .bind(blob)
        .bind(self.org_id)
        .bind(vec![5_u8; 32])
        .bind(size)
        .bind(filename)
        .bind(who.id)
        .bind(format!("blobs/{blob}"))
        .execute(&self.pool)
        .await
        .unwrap();
    }

    /// Lets the wait of a job that was queued again pass.
    pub async fn pass_retry_delay(&self) {
        sqlx::query(
            "UPDATE office_import_jobs SET updated_at = updated_at - interval '1 minute' \
             WHERE status = 'queued'",
        )
        .execute(&self.pool)
        .await
        .unwrap();
    }

    pub async fn count(&self, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    pub async fn reserved(&self, blob: Uuid) -> bool {
        self.count(
            "SELECT count(*) FROM workspace_upload_reservations WHERE blob_id = $1",
            blob,
        )
        .await
            == 1
    }

    pub async fn reclaim_scheduled(&self, blob: Uuid) -> bool {
        self.count(
            "SELECT count(*) FROM scheduled_jobs \
             WHERE kind = 'blob.reclaim' AND payload->>'blobId' = $1::text",
            blob,
        )
        .await
            == 1
    }

    /// The assets of the organization.
    pub async fn assets(&self) -> i64 {
        self.count(
            "SELECT count(*) FROM workspace_assets WHERE org_id = $1",
            self.org_id,
        )
        .await
    }

    pub async fn set_used_bytes(&self, bytes: u64) {
        sqlx::query(
            "INSERT INTO workspace_org_storage (org_id, active_blob_bytes) VALUES ($1, $2) \
             ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes",
        )
        .bind(self.org_id)
        .bind(i64::try_from(bytes).unwrap())
        .execute(&self.pool)
        .await
        .unwrap();
    }

    /// No asset, and no trace of the source.
    pub async fn assert_nothing_left(&self, source: Uuid) {
        assert_eq!(self.assets().await, 0);
        assert!(!self.reserved(source).await);
        assert!(self.reclaim_scheduled(source).await);
    }

    /// Waits until `count` backends of this database stand at a lock.
    pub async fn wait_until_blocked(&self, count: i64) {
        let waiting = "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'";
        for _ in 0..500 {
            let blocked: i64 = sqlx::query_scalar(waiting)
                .fetch_one(&self.pool)
                .await
                .unwrap();
            if blocked >= count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("fewer than {count} callers are waiting for a lock");
    }

    /// Waits until the loop has moved `job` to `status`.
    pub async fn wait_until_status(&self, job: Uuid, status: &str) {
        for _ in 0..500 {
            let now: String =
                sqlx::query_scalar("SELECT status FROM office_import_jobs WHERE id = $1")
                    .bind(job)
                    .fetch_one(&self.pool)
                    .await
                    .unwrap();
            if now == status {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the job never became {status}");
    }

    /// The Workspace service, as boot builds it.
    pub fn workspace(&self) -> WorkspaceService {
        workspace_service(self.pool.clone(), LIMIT)
    }

    /// The service of a server that can import nothing.
    pub fn without_formats(&self) -> Arc<OfficeImports> {
        service_with(
            self.pool.clone(),
            self.child.clone(),
            self.store.clone(),
            2,
            OfficeImporters::new(),
        )
    }

    /// The owner of a second organization on the same server.
    pub async fn outsider(&self) -> Person {
        let mut tx = self.pool.begin().await.unwrap();
        let created = create_org_with_owner(
            &mut tx,
            &self.auth,
            OrgCreation::Seed,
            Uuid::now_v7(),
            "Cahaya Timur",
            Uuid::now_v7(),
            "dewi.lestari@cahaya-timur.test",
            "Dewi Lestari",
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
        Person {
            id: session.me.user.id,
            cookie: format!("achilles_session={}", session.token),
        }
    }

    pub async fn expire_lease(&self, job: Uuid) {
        let done = sqlx::query(
            "UPDATE office_import_jobs SET lease_expires_at = clock_timestamp() \
             - interval '1 second' WHERE id = $1 AND status = 'running'",
        )
        .bind(job)
        .execute(&self.pool)
        .await
        .unwrap();
        assert_eq!(done.rows_affected(), 1);
    }
}

pub fn id_of(body: &Value) -> Uuid {
    body["id"].as_str().unwrap().parse().unwrap()
}

pub fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_default()
}

pub async fn send(
    app: Router,
    who: Person,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::COOKIE, &who.cookie)
        .header(header::ORIGIN, WEB_ORIGIN);
    let body = match body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    let res = app.oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

pub fn guard() -> Arc<PgBlobQuotaGuard> {
    guard_of(LIMIT)
}

fn guard_of(limit: u64) -> Arc<PgBlobQuotaGuard> {
    Arc::new(PgBlobQuotaGuard::new(limit, quota_contributors()))
}

fn workspace_service(pool: PgPool, limit: u64) -> WorkspaceService {
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = workspace_hooks_for_test(limit, &quota_contributors()).unwrap();
    WorkspaceService::new(pool, perm, hooks)
}

fn workspace_service_closed(pool: PgPool, limit: u64) -> WorkspaceService {
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = workspace_hooks(limit, &quota_contributors()).unwrap();
    WorkspaceService::new(pool, perm, hooks)
}

fn blob_service(pool: PgPool, store: MemStore, limit: u64) -> BlobService {
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    let config = S3Config {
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
    };
    BlobService::new(pool, perm, Arc::new(store), config).with_quota_guard(guard_of(limit))
}

/// A service with `jobs` slots, as boot builds it.
pub fn import_service(
    pool: PgPool,
    child: Arc<FakeChild>,
    store: MemStore,
    jobs: usize,
) -> Arc<OfficeImports> {
    let importer: Arc<dyn OfficeImporter> = Arc::new(StubImporter(child.clone()));
    let importers = OfficeImporters::new()
        .with(OfficeFormat::Xlsx, importer.clone())
        .with(OfficeFormat::Csv, importer);
    service_with(pool, child, store, jobs, importers)
}

/// [`import_service`] with the pictures format beside the stub.
pub fn deck_service(
    pool: PgPool,
    child: Arc<FakeChild>,
    store: MemStore,
    deck: &Arc<Deck>,
    limit: u64,
) -> Arc<OfficeImports> {
    let stub: Arc<dyn OfficeImporter> = Arc::new(StubImporter(child.clone()));
    let importers = OfficeImporters::new()
        .with(OfficeFormat::Xlsx, stub)
        .with(OfficeFormat::Pptx, Arc::new(DeckImporter(deck.clone())));
    service_of(pool, child, store, 2, importers, limit, false)
}

pub fn service_with(
    pool: PgPool,
    child: Arc<dyn ImportChild>,
    store: MemStore,
    jobs: usize,
    importers: OfficeImporters,
) -> Arc<OfficeImports> {
    service_of(pool, child, store, jobs, importers, LIMIT, false)
}

/// [`import_service`] under the closing hooks: every start refuses, and a claimed job's
/// commit refuses its kind.
fn service_closed(pool: PgPool, child: Arc<FakeChild>, store: MemStore) -> Arc<OfficeImports> {
    let importer: Arc<dyn OfficeImporter> = Arc::new(StubImporter(child.clone()));
    let importers = OfficeImporters::new()
        .with(OfficeFormat::Xlsx, importer.clone())
        .with(OfficeFormat::Csv, importer);
    service_of(pool, child, store, 2, importers, LIMIT, true)
}

fn service_of(
    pool: PgPool,
    child: Arc<dyn ImportChild>,
    store: MemStore,
    jobs: usize,
    importers: OfficeImporters,
    limit: u64,
    closed: bool,
) -> Arc<OfficeImports> {
    Arc::new(OfficeImports::new(OfficeImportsParts {
        pool: pool.clone(),
        quota_guard: guard_of(limit),
        blobs: Arc::new(blob_service(pool.clone(), store.clone(), limit)),
        semaphore: Arc::new(OfficeSemaphore::new(jobs)),
        importers,
        child,
        store: Arc::new(store),
        workspace: if closed {
            workspace_service_closed(pool.clone(), limit)
        } else {
            workspace_service(pool.clone(), limit)
        },
        crdt: Arc::new(
            CrdtStore::new(pool).with_reservation_releaser(Arc::new(PgUploadReservationReleaser)),
        ),
        document_limits: HashMap::from([
            (AssetKind::Sheet, 16_777_216),
            (AssetKind::Slide, 16_777_216),
        ]),
    }))
}

fn router(
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    store: MemStore,
    imports: Arc<OfficeImports>,
) -> Router {
    let capabilities: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
    let web = WebConfig {
        cors_allowed_origins: Vec::new(),
        web_origin: WEB_ORIGIN.to_owned(),
        trusted_proxies: Vec::new(),
    };
    let auth = AuthState::new(auth_svc, web, false, Duration::from_secs(3600))
        .with_capabilities(capabilities);
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm))
        .with_workspace_hooks(workspace_hooks_for_test(LIMIT, &quota_contributors()).unwrap())
        .with_office_imports(Some(imports));
    let blobs = blob_service(pool.clone(), store, LIMIT);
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
    let registry = NotificationRegistry::new()
        .register(Arc::new(NoopSource))
        .unwrap();
    let notifications = NotificationsState::new(
        auth.clone(),
        pool.clone(),
        Arc::new(registry),
        Arc::new(NoopPublisher),
    );
    build_app_for_env(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        Some(Arc::new(blobs)),
        ws,
        chat,
        notifications,
        AppEnv::Test,
        None,
    )
}
