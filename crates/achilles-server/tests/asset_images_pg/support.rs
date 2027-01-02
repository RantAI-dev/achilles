//! The in-process router with a blob service and the booted server's Workspace hooks, an in-memory
//! object store, seeded blobs, the real reclaim job and compaction, and the second connection the
//! races hold their locks on. Stubs and onboarding are those of `doc_comments_pg/support.rs`.
//!
//! Registrations made through HTTP here are pastes of a blob another member uploaded, so the
//! server takes width and height from the source and reads no object.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_blobs::{
    BLOB_RECLAIM_JOB, BlobReclaimHandler, BlobService, BoxFuture, ObjectStore, StoreError,
    VerifiedObject, schedule_blob_reclaim,
};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::s3_config::S3Config;
use achilles_crdt::{CompactKind, CrdtStore};
use achilles_db::jobs::{
    DueJob, JobContext, JobRegistry, ScheduledJobHandler, run_due_jobs_for_org,
};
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
use achilles_server::storage_boot::{
    quota_contributors, workspace_hooks_for_test as workspace_hooks,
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
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;
use yrs::{Doc, Transact, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};

use super::pg;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";

pub const LIMIT: i64 = 10_000_000;
pub const SIZE: i64 = 4096;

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

/// Object keys and their bytes. A registration by paste and a presigned download read none.
#[derive(Clone, Default)]
pub struct MemStore {
    objects: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

impl ObjectStore for MemStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            let objects = self.objects.lock().unwrap();
            Ok(objects.get(key).map(|bytes| bytes.len() as u64))
        })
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
    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.objects.lock().unwrap().remove(key);
            Ok(())
        })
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

fn guard() -> Arc<PgBlobQuotaGuard> {
    let limit = u64::try_from(LIMIT).unwrap();
    Arc::new(PgBlobQuotaGuard::new(limit, quota_contributors()))
}

fn router(pool: PgPool, auth_svc: Arc<AuthService>, store: MemStore) -> Router {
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
    let limit = u64::try_from(LIMIT).unwrap();
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm))
        .with_workspace_hooks(workspace_hooks(limit, &quota_contributors()).unwrap());
    let blobs = BlobService::new(
        pool.clone(),
        Arc::clone(&perm),
        Arc::new(store),
        s3_config(),
    )
    .with_quota_guard(guard());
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
}

pub fn call(who: &Person, method: &'static str, uri: String, body: Option<Value>) -> Call {
    Call {
        cookie: who.cookie.clone(),
        method,
        uri,
        body,
    }
}

pub fn paste(who: &Person, asset: Uuid, blob: Uuid, source: Uuid) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/images");
    let body = json!({ "blobId": blob, "sourceAssetId": source });
    call(who, "POST", uri, Some(body))
}

pub fn download(who: &Person, asset: Uuid, blob: Uuid) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/images/{blob}/download");
    call(who, "GET", uri, None)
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
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, json)
}

pub fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_default()
}

/// The Yjs document behind one Docs asset, giving the updates the server appends.
#[derive(Default)]
pub struct Editor {
    doc: Doc,
}

impl Editor {
    pub fn image(&self, blob: Uuid) -> Vec<u8> {
        let body = self.doc.get_or_insert_xml_fragment("default");
        let mut txn = self.doc.transact_mut();
        let image = body.push_back(&mut txn, XmlElementPrelim::empty("image"));
        image.insert_attribute(&mut txn, "src", format!("/v1/blobs/{blob}"));
        txn.encode_update_v1()
    }

    pub fn text(&self) -> Vec<u8> {
        let body = self.doc.get_or_insert_xml_fragment("default");
        let mut txn = self.doc.transact_mut();
        let paragraph = body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new("Weekly site report"));
        txn.encode_update_v1()
    }

    pub fn clear(&self) -> Vec<u8> {
        let body = self.doc.get_or_insert_xml_fragment("default");
        let mut txn = self.doc.transact_mut();
        let len = body.len(&txn);
        body.remove_range(&mut txn, 0, len);
        txn.encode_update_v1()
    }
}

pub struct World {
    pub db: pg::TestDb,
    /// Wider than `db.pool`: a race holds a request, a job and the watcher at once.
    pub pool: PgPool,
    pub org_id: Uuid,
    pub owner: Person,
    /// Uploads every seeded blob, so no caller here owns one by upload.
    pub uploader: Person,
    store: MemStore,
    auth: Arc<AuthService>,
    app: Router,
}

impl World {
    pub async fn new() -> Self {
        let db = pg::TestDb::new().await;
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url)
            .unwrap()
            .database(db.db_name());
        let pool = PgPoolOptions::new()
            .max_connections(10)
            .connect_with(options)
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
        let store = MemStore::default();
        let app = router(pool.clone(), auth.clone(), store.clone());
        let owner = Person {
            id: session.me.user.id,
            cookie: format!("achilles_session={}", session.token),
        };
        let mut world = Self {
            org_id: session.me.organization.id,
            uploader: Person {
                id: Uuid::nil(),
                cookie: String::new(),
            },
            owner,
            db,
            pool,
            store,
            auth,
            app,
        };
        world.uploader = world.member("uploader@acme.test").await;
        world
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

    /// A document the owner creates in My Drive.
    pub async fn doc(&self) -> Uuid {
        let body = json!({ "kind": "doc", "title": "Launch plan" });
        let uri = "/v1/workspace/assets".to_owned();
        let request = call(&self.owner, "POST", uri, Some(body));
        let made = self.ok(request, StatusCode::CREATED).await;
        made["id"].as_str().unwrap().parse().unwrap()
    }

    pub async fn grant(&self, asset: Uuid, email: &str, role: &str) {
        let uri = format!("/v1/workspace/assets/{asset}/grants");
        let body = json!({ "email": email, "role": role });
        let request = call(&self.owner, "POST", uri, Some(body));
        self.ok(request, StatusCode::CREATED).await;
    }

    /// A user group with `member` in it that holds `role` on `asset`.
    pub async fn group_grant(&self, asset: Uuid, member: &Person, role: &str) -> Uuid {
        let body = json!({ "handle": "site-crew", "name": "Site crew" });
        let request = call(
            &self.owner,
            "POST",
            "/v1/user-groups".to_owned(),
            Some(body),
        );
        let group = self.ok(request, StatusCode::CREATED).await["id"]
            .as_str()
            .unwrap()
            .parse::<Uuid>()
            .unwrap();
        let uri = format!("/v1/user-groups/{group}/members");
        let body = json!({ "userId": member.id });
        let request = call(&self.owner, "POST", uri, Some(body));
        self.ok(request, StatusCode::CREATED).await;
        let uri = format!("/v1/workspace/assets/{asset}/grants");
        let body = json!({ "groupId": group, "role": role });
        let request = call(&self.owner, "POST", uri, Some(body));
        self.ok(request, StatusCode::CREATED).await;
        group
    }

    /// The Workspace service itself, for a request that has already passed its session check.
    pub fn workspace(&self) -> WorkspaceService {
        let limit = u64::try_from(LIMIT).unwrap();
        WorkspaceService::new(
            self.pool.clone(),
            Arc::new(PgPermissionService::new(self.pool.clone())),
            workspace_hooks(limit, &quota_contributors()).unwrap(),
        )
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

    /// A ready PNG of `SIZE` bytes the uploader owns, with its object. No reservation.
    pub async fn blob(&self) -> Uuid {
        let blob = Uuid::now_v7();
        let key = format!("blobs/{}/{blob}", self.org_id);
        sqlx::query(
            "INSERT INTO blobs (id, org_id, sha256, size, content_type, detected_type, filename, \
             status, uploaded_by, storage_key, expires_at, uploaded_at) \
             VALUES ($1, $2, $3, $4, 'image/png', 'image/png', 'diagram.png', 'ready', $5, $6, \
             now() + interval '1 hour', now())",
        )
        .bind(blob)
        .bind(self.org_id)
        .bind(vec![0_u8; 32])
        .bind(SIZE)
        .bind(self.uploader.id)
        .bind(&key)
        .execute(&self.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, \
             subject_type, subject_id) VALUES ($1, $2, 'blob', $3, 'owner', 'user', $4)",
        )
        .bind(Uuid::now_v7())
        .bind(self.org_id)
        .bind(blob)
        .bind(self.uploader.id)
        .execute(&self.pool)
        .await
        .unwrap();
        self.store
            .objects
            .lock()
            .unwrap()
            .insert(key, vec![0_u8; 8]);
        blob
    }

    /// A registration written by SQL: what the asset has before the request under test.
    pub async fn seed_registration(&self, asset: Uuid, blob: Uuid) {
        let sql = "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
                   VALUES ($1, $2, $3, 640, 480)";
        self.exec(sql, &[self.org_id, asset, blob]).await;
    }

    /// A document that already has a new blob registered: the source of a paste.
    pub async fn source(&self) -> (Uuid, Uuid) {
        let (asset, blob) = (self.doc().await, self.blob().await);
        self.seed_registration(asset, blob).await;
        (asset, blob)
    }

    pub async fn blobs(&self, blob: Uuid) -> i64 {
        let sql = "SELECT count(*) FROM blobs WHERE id = $1";
        self.count(sql, blob).await
    }

    pub async fn registrations(&self, blob: Uuid) -> i64 {
        let sql = "SELECT count(*) FROM workspace_asset_images WHERE blob_id = $1";
        self.count(sql, blob).await
    }

    pub async fn reservations(&self, blob: Uuid) -> i64 {
        let sql = "SELECT count(*) FROM workspace_upload_reservations WHERE blob_id = $1";
        self.count(sql, blob).await
    }

    pub async fn reserved_bytes(&self) -> i64 {
        let sql = "SELECT COALESCE(sum(reserved_bytes), 0)::bigint FROM workspace_org_storage \
                   WHERE org_id = $1";
        self.count(sql, self.org_id).await
    }

    pub async fn snapshot_bytes(&self) -> i64 {
        let sql = "SELECT COALESCE(sum(size_bytes), 0)::bigint FROM crdt_snapshots \
                   WHERE org_id = $1";
        self.count(sql, self.org_id).await
    }

    pub async fn used_bytes(&self) -> i64 {
        let uri = "/v1/workspace/storage".to_owned();
        let request = call(&self.owner, "GET", uri, None);
        self.ok(request, StatusCode::OK).await["usedBytes"]
            .as_i64()
            .unwrap()
    }

    pub fn has_object(&self, blob: Uuid) -> bool {
        let key = format!("blobs/{}/{blob}", self.org_id);
        self.store.objects.lock().unwrap().contains_key(&key)
    }

    /// Appends one update to the document and compacts it, as the compaction worker does.
    pub async fn compact(&self, asset: Uuid, update: &[u8], kind: CompactKind) {
        let store = CrdtStore::new(self.pool.clone())
            .with_extractor(Arc::new(achilles_docs::DocsHandler::new(self.pool.clone())))
            .with_reservation_releaser(Arc::new(PgUploadReservationReleaser));
        store
            .append_updates(self.org_id, asset, 1, &[update])
            .await
            .unwrap();
        store.compact(asset, kind).await.unwrap();
    }

    /// Schedules a reclaim of the blob and runs every reclaim of the org as if a day had passed.
    pub async fn reclaim_when_due(&self, blob: Uuid) -> u32 {
        let mut conn = self.pool.acquire().await.unwrap();
        schedule_blob_reclaim(&mut conn, self.org_id, blob)
            .await
            .unwrap();
        drop(conn);
        let registry = JobRegistry::new()
            .register(Arc::new(
                BlobReclaimHandler::new().with_quota_guard(guard()),
            ))
            .unwrap();
        let kind = Some(BLOB_RECLAIM_JOB);
        let report = run_due_jobs_for_org(&self.pool, &registry, self.org_id, kind, 90_000, 20)
            .await
            .unwrap();
        assert_eq!((report.failed, report.retried), (0, 0));
        report.succeeded
    }

    /// One `blob.reclaim` run in its own transaction, on its own task, with the backend's pid.
    pub async fn reclaim(&self, blob: Uuid) -> (i32, JoinHandle<()>) {
        let mut tx = self.pool.begin().await.unwrap();
        let pid = backend_pid(&mut tx).await;
        let job = DueJob {
            id: Uuid::now_v7(),
            org_id: self.org_id,
            kind: BLOB_RECLAIM_JOB.to_owned(),
            dedupe_key: None,
            payload: json!({ "blobId": blob }),
            run_at_ms: 0,
            attempts: 0,
        };
        let handler = BlobReclaimHandler::new().with_quota_guard(guard());
        let task = tokio::spawn(async move {
            let ctx = JobContext { now_ms: 0 };
            handler.run(&mut tx, &job, &ctx).await.unwrap();
            tx.commit().await.unwrap();
        });
        (pid, task)
    }

    /// A second connection with an open transaction, and its backend's pid.
    pub async fn holder(&self) -> (PgConnection, i32) {
        let options = (*self.pool.connect_options()).clone();
        let mut conn = PgConnection::connect_with(&options).await.unwrap();
        sqlx::query("BEGIN").execute(&mut conn).await.unwrap();
        let pid = backend_pid(&mut conn).await;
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

    pub fn spawn(&self, request: Call) -> JoinHandle<(StatusCode, Value)> {
        tokio::spawn(send(self.app.clone(), request))
    }
}

async fn backend_pid(conn: &mut PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(conn)
        .await
        .unwrap()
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
