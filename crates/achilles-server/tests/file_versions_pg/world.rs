//! The in-process router over a real database and the store in memory, with the requests and the
//! people the upload tests use.

use std::net::{IpAddr, Ipv4Addr};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_blobs::{BlobService, BoxFuture};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::WebConfig;
use achilles_notify::{NotificationEvent, NotificationPublisher, NotificationRegistry};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::storage_boot::{quota_contributors, workspace_hooks};
use achilles_server::{
    AppState, AuthState, ChatState, NotificationsState, OrgState, ProbeError, ReadinessProbe,
    ThumbnailTasks, WsState, build_app_with_notifications,
};
use achilles_workspace::storage::{PgBlobQuotaGuard, reconcile_org};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sha2_011::{Digest, Sha256};
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::store::{MemStore, Object, s3_config};

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";
pub const ROOMY: u64 = 10_000_000;

struct DenySessions;
impl SessionCheck for DenySessions {
    fn session_by_id(
        &self,
        _session_id: Uuid,
    ) -> BoxFuture<'_, Result<achilles_auth::SessionContext, SessionCheckError>> {
        Box::pin(async { Err(SessionCheckError::Inactive) })
    }
}

struct NoVisibility;
impl PresenceVisibility for NoVisibility {
    fn visible<'a>(
        &'a self,
        _viewer: &'a achilles_auth::SessionContext,
        _targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<std::collections::HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(std::collections::HashSet::new()) })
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
    pub email: String,
}

/// One HTTP request, owned so it can run on its own task.
pub struct Call {
    cookie: String,
    method: &'static str,
    uri: String,
    content_type: &'static str,
    body: Vec<u8>,
    key: Option<String>,
}

pub fn call(who: &Person, method: &'static str, uri: String, body: Option<Value>) -> Call {
    Call {
        cookie: who.cookie.clone(),
        method,
        uri,
        content_type: "application/json",
        body: body.map_or_else(Vec::new, |value| value.to_string().into_bytes()),
        key: None,
    }
}

pub fn post_version(who: &Person, asset: Uuid, blob: Uuid) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/versions");
    call(who, "POST", uri, Some(json!({ "blobId": blob })))
}

pub fn start_version(who: &Person, asset: Uuid, bytes: &[u8]) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/versions/uploads");
    call(who, "POST", uri, Some(upload_body("next.bin", bytes)))
}

pub fn trash(who: &Person, asset: Uuid) -> Call {
    call(
        who,
        "POST",
        format!("/v1/workspace/assets/{asset}/trash"),
        None,
    )
}

pub fn purge(who: &Person, asset: Uuid) -> Call {
    call(who, "DELETE", format!("/v1/workspace/assets/{asset}"), None)
}

pub fn put_thumbnail(who: &Person, asset: Uuid, version: Option<Uuid>) -> Call {
    let query = version.map_or_else(String::new, |id| format!("?versionId={id}"));
    let uri = format!("/v1/workspace/assets/{asset}/thumbnail{query}");
    let mut request = call(who, "PUT", uri, None);
    request.content_type = "image/jpeg";
    request.body = jpeg(0);
    request
}

/// A 10 by 10 JPEG header the upload sniff and the thumbnail checks accept, told apart by `tag`.
pub fn jpeg(tag: u8) -> Vec<u8> {
    vec![
        0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x0A, 0x00, 0x0A, 0x03, 0x01, 0x22, 0x00,
        0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xFF, 0xD9, tag,
    ]
}

/// `size` bytes that equal no other `(tag, size)` pair.
pub fn filled(tag: u8, size: usize) -> Vec<u8> {
    vec![tag; size]
}

fn upload_body(filename: &str, bytes: &[u8]) -> Value {
    let content_type = if bytes.starts_with(&[0xFF, 0xD8]) {
        "image/jpeg"
    } else {
        "application/octet-stream"
    };
    json!({
        "filename": filename,
        "contentType": content_type,
        "sizeBytes": bytes.len(),
        "sha256": hex::encode(Sha256::digest(bytes)),
    })
}

pub fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_default()
}

pub fn id_of(value: &Value) -> Uuid {
    value.as_str().expect("an id").parse().unwrap()
}

pub type Reply = (StatusCode, Value);

async fn send(app: Router, request: Call) -> Reply {
    let mut builder = Request::builder()
        .method(request.method)
        .uri(&request.uri)
        .header(header::COOKIE, &request.cookie)
        .header(header::ORIGIN, WEB_ORIGIN)
        .header(header::CONTENT_TYPE, request.content_type);
    if let Some(key) = &request.key {
        builder = builder.header("Idempotency-Key", key);
    }
    let body = Body::from(request.body);
    let res = app.oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

pub struct World {
    pub db: TestDb,
    /// Wider than `db.pool`: a race holds two requests, a holder and the watcher at once.
    pub pool: PgPool,
    pub org: Uuid,
    pub owner: Person,
    pub store: Arc<MemStore>,
    pub limit: u64,
    auth: Arc<AuthService>,
    app: Router,
}

impl World {
    /// An organization with a signed-in owner and `limit` bytes of storage.
    pub async fn new(limit: u64) -> Self {
        let db = TestDb::new().await;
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
        let store = Arc::new(MemStore::new());
        let app = router(pool.clone(), auth.clone(), store.clone(), limit);
        Self {
            org: session.me.organization.id,
            owner: Person {
                id: session.me.user.id,
                cookie: format!("achilles_session={}", session.token),
                email: "owner@acme.test".to_owned(),
            },
            db,
            pool,
            store,
            limit,
            auth,
            app,
        }
    }

    /// Every test ends here: the ledger must equal a recount from the rows.
    pub async fn finish(self) {
        let outcome = reconcile_org(&self.pool, self.org).await.unwrap();
        assert!(!outcome.has_drift(), "{outcome:?}");
        drop(self.app);
        self.pool.close().await;
        self.db.finish().await;
    }

    pub async fn member(&self, email: &str) -> Person {
        let mut tx = self.pool.begin().await.unwrap();
        let invite = NewInvite {
            org_id: self.org,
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
            email: email.to_owned(),
        }
    }

    pub async fn send(&self, request: Call) -> Reply {
        send(self.app.clone(), request).await
    }

    /// Sends and requires `status`.
    pub async fn ok(&self, request: Call, status: StatusCode) -> Value {
        let what = format!("{} {}", request.method, request.uri);
        let (got, body) = self.send(request).await;
        assert_eq!(got, status, "{what}: {body}");
        body
    }

    pub fn spawn(&self, request: Call) -> JoinHandle<Reply> {
        tokio::spawn(send(self.app.clone(), request))
    }

    /// The browser's part of an upload start's answer: PUT the bytes with its headers, complete.
    pub async fn complete(&self, who: &Person, created: &Value, bytes: &[u8]) -> Uuid {
        let blob = id_of(&created["blob"]["id"]);
        let header_of = |name: &str| {
            let headers = created["upload"]["headers"].as_array().unwrap();
            headers
                .iter()
                .find(|h| h["name"].as_str().unwrap().eq_ignore_ascii_case(name))
                .map(|h| h["value"].as_str().unwrap().to_owned())
        };
        let object = Object {
            bytes: bytes.to_vec(),
            content_type: header_of("content-type").expect("a content type"),
            disposition: header_of("content-disposition"),
        };
        self.store
            .insert(format!("uploads/{}/{blob}", self.org), object);
        let uri = format!("/v1/blobs/{blob}/complete");
        self.ok(call(who, "POST", uri, None), StatusCode::OK).await;
        blob
    }

    /// A ready blob from `POST {uri}`, one of the upload start routes.
    pub async fn upload(&self, who: &Person, uri: String, name: &str, bytes: &[u8]) -> Uuid {
        let request = call(who, "POST", uri, Some(upload_body(name, bytes)));
        let created = self.ok(request, StatusCode::CREATED).await;
        self.complete(who, &created, bytes).await
    }

    /// A ready blob for a new version of `asset`, holding a reservation.
    pub async fn ready(&self, who: &Person, asset: Uuid, bytes: &[u8]) -> Uuid {
        let uri = format!("/v1/workspace/assets/{asset}/versions/uploads");
        self.upload(who, uri, "next.bin", bytes).await
    }

    /// A file at version 1 in the owner's My Drive: (asset id, its blob id).
    pub async fn file(&self, bytes: &[u8]) -> (Uuid, Uuid) {
        let uri = "/v1/workspace/uploads".to_owned();
        let blob = self.upload(&self.owner, uri, "first.bin", bytes).await;
        (self.attach(&self.owner, blob).await, blob)
    }

    pub async fn attach(&self, who: &Person, blob: Uuid) -> Uuid {
        let body = json!({ "blobId": blob });
        let request = call(who, "POST", "/v1/workspace/files".to_owned(), Some(body));
        id_of(&self.ok(request, StatusCode::CREATED).await["id"])
    }

    /// Uploads `bytes` and makes them the next version: (the uploaded blob, the 201 answer).
    pub async fn new_version(&self, who: &Person, asset: Uuid, bytes: &[u8]) -> (Uuid, Value) {
        let blob = self.ready(who, asset, bytes).await;
        let request = post_version(who, asset, blob);
        (blob, self.ok(request, StatusCode::CREATED).await)
    }

    /// Gives `who` a direct `role` on the owner's asset and returns the grant's id.
    pub async fn grant(&self, asset: Uuid, who: &Person, role: &str) -> Uuid {
        let uri = format!("/v1/workspace/assets/{asset}/grants");
        let body = json!({ "email": who.email, "role": role });
        let request = call(&self.owner, "POST", uri, Some(body));
        id_of(&self.ok(request, StatusCode::CREATED).await["id"])
    }

    /// Posts `blob` as a chat message attachment in a new channel.
    pub async fn attach_to_chat(&self, blob: Uuid) {
        let body = json!({ "kind": "channel", "name": "site crew", "memberIds": [] });
        let request = call(
            &self.owner,
            "POST",
            "/v1/conversations".to_owned(),
            Some(body),
        );
        let channel = id_of(&self.ok(request, StatusCode::CREATED).await["id"]);
        let uri = format!("/v1/conversations/{channel}/messages");
        let body = json!({ "body": "the latest sheet", "attachmentIds": [blob] });
        let mut request = call(&self.owner, "POST", uri, Some(body));
        request.key = Some(format!("k-{}", Uuid::now_v7()));
        self.ok(request, StatusCode::CREATED).await;
    }
}

fn router(pool: PgPool, auth_svc: Arc<AuthService>, store: Arc<MemStore>, limit: u64) -> Router {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let contributors = quota_contributors();
    let guard = Arc::new(PgBlobQuotaGuard::new(limit, contributors.clone()));
    let blobs = Arc::new(
        BlobService::new(pool.clone(), perm.clone(), store, s3_config()).with_quota_guard(guard),
    );
    let web = WebConfig {
        cors_allowed_origins: Vec::new(),
        web_origin: WEB_ORIGIN.to_owned(),
        trusted_proxies: Vec::new(),
    };
    let auth = AuthState::new(auth_svc, web, true, Duration::from_secs(3600));
    let org = OrgState::new(auth.clone(), pool.clone(), perm.clone())
        .with_thumbnail_tasks(ThumbnailTasks::with_limits(64, 8))
        .with_workspace_hooks(workspace_hooks(limit, &contributors).unwrap());
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let gateway = Gateway::new(
        GatewaySettings::default(),
        Arc::clone(&tickets),
        Arc::new(DenySessions),
        Arc::new(NoVisibility),
        Arc::new(BroadcastBus::new(256)),
    );
    let ws = WsState::new(auth.clone(), gateway, tickets, Vec::new());
    let chat = ChatState::new(
        auth.clone(),
        pool.clone(),
        perm.clone(),
        Arc::new(tokio::sync::Notify::new()),
        Some(blobs.clone()),
    );
    let notifications = NotificationsState::new(
        auth,
        pool,
        Arc::new(NotificationRegistry::new()),
        Arc::new(NullPublisher),
    );
    build_app_with_notifications(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        Some(blobs),
        ws,
        chat,
        notifications,
    )
}
