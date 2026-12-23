#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The routes of an upload in parts: what they answer without object storage, and what their log
//! lines and error bodies keep to themselves. Real PostgreSQL; the S3 side is a stub on loopback.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, SessionContext};
use achilles_blobs::{BlobService, S3ObjectStore};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::WebConfig;
use achilles_core::s3_config::S3Config;
use achilles_notify::{NotificationEvent, NotificationPublisher, NotificationRegistry};
use achilles_perm::PgPermissionService;
use achilles_realtime::BoxFuture;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::{
    AppState, AuthState, ChatState, NotificationsState, OrgState, ProbeError, ReadinessProbe,
    WsState, build_app_with_notifications, logging,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, Uri};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use tracing::level_filters::LevelFilter;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const UPLOAD_ID: &str = "stub-upload-id-nobody-may-read";

struct OkProbe;

impl ReadinessProbe for OkProbe {
    fn check_postgres(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ProbeError>> + Send + '_>>
    {
        Box::pin(async { Ok(()) })
    }
}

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

/// The full app over one organization whose owner is signed in.
struct App {
    router: Router,
    cookie: String,
}

impl App {
    async fn new(pool: &PgPool, s3_endpoint: Option<String>) -> Self {
        let auth_service = Arc::new(AuthService::new(
            pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let mut tx = pool.begin().await.unwrap();
        let created = create_org_with_owner(
            &mut tx,
            &auth_service,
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
        let client = ClientInfo {
            ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            user_agent: None,
        };
        let session = auth_service
            .accept_invite(&token, "strong-password-1234", None, &client)
            .await
            .unwrap();

        let perm: Arc<dyn achilles_perm::PermissionService> =
            Arc::new(PgPermissionService::new(pool.clone()));
        let blobs = s3_endpoint.map(|endpoint| {
            let config = S3Config {
                public_endpoint: endpoint.clone(),
                endpoint,
                bucket: "stub-bucket".to_owned(),
                region: "us-east-1".to_owned(),
                access_key_id: "stub".to_owned(),
                secret_access_key: "stub".to_owned(),
                timeout: Duration::from_secs(5),
                upload_ttl: Duration::from_secs(900),
                download_ttl: Duration::from_secs(300),
                max_size_bytes: 26_214_400,
            };
            let store = Arc::new(S3ObjectStore::new(&config).unwrap());
            Arc::new(BlobService::new(pool.clone(), perm.clone(), store, config))
        });
        let auth = AuthState::new(
            auth_service,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: WEB_ORIGIN.to_owned(),
                trusted_proxies: Vec::new(),
            },
            true,
            Duration::from_secs(3600),
        );
        let tickets = Arc::new(TicketStore::new(
            Arc::new(SystemClock),
            TicketSettings::default(),
        ));
        let gateway = Gateway::new(
            GatewaySettings::default(),
            Arc::clone(&tickets),
            Arc::new(DenySessions),
            Arc::new(NoVisibility),
            Arc::new(BroadcastBus::new(16)),
        );
        // The full builder, because only it mounts the Workspace routes.
        let router = build_app_with_notifications(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            OrgState::new(auth.clone(), pool.clone(), perm.clone()),
            blobs.clone(),
            WsState::new(auth.clone(), gateway, tickets, Vec::new()),
            ChatState::new(
                auth.clone(),
                pool.clone(),
                perm,
                Arc::new(tokio::sync::Notify::new()),
                blobs,
            ),
            NotificationsState::new(
                auth,
                pool.clone(),
                Arc::new(NotificationRegistry::new()),
                Arc::new(NullPublisher),
            ),
        );
        Self {
            router,
            cookie: format!("achilles_session={}", session.token),
        }
    }

    /// The status, `Retry-After` and body of one signed-in request.
    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Option<String>, String) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("Origin", WEB_ORIGIN)
            .header("Cookie", &self.cookie);
        if body.is_some() {
            request = request.header("Content-Type", "application/json");
        }
        let body = body.map_or_else(Body::empty, |json| Body::from(json.to_string()));
        let response = self
            .router
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let retry = response
            .headers()
            .get("Retry-After")
            .map(|value| value.to_str().unwrap().to_owned());
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, retry, String::from_utf8(bytes.to_vec()).unwrap())
    }
}

fn start_body() -> Value {
    json!({ "filename": "film.bin", "contentType": "application/octet-stream", "sizeBytes": 3 })
}

#[tokio::test]
async fn without_storage_every_multipart_route_answers_503() {
    recorded_log();
    let db = pg::TestDb::new().await;
    let app = App::new(&db.pool, None).await;
    let upload = format!("/v1/blobs/multipart/{}", Uuid::now_v7());
    let routes = [
        (
            "POST",
            "/v1/workspace/uploads/multipart".to_owned(),
            Some(start_body()),
        ),
        (
            "POST",
            format!("{upload}/parts"),
            Some(json!({ "partNumbers": [1] })),
        ),
        (
            "POST",
            format!("{upload}/complete"),
            Some(json!({ "parts": [] })),
        ),
        ("GET", upload.clone(), None),
        ("DELETE", upload, None),
    ];
    for (method, path, body) in routes {
        let (status, retry, answer) = app.call(method, &path, body).await;
        let answer: Value = serde_json::from_str(&answer).unwrap();
        assert_eq!(status, 503, "{method} {path}");
        assert_eq!(answer["error"]["code"], "unavailable", "{method} {path}");
        assert_eq!(retry.as_deref(), Some("60"), "{method} {path}");
    }
    db.finish().await;
}

/// An S3 that starts uploads and refuses every list of parts.
async fn stub_s3() -> String {
    async fn answer(method: Method, uri: Uri) -> (StatusCode, String) {
        if method == Method::POST && uri.query().is_some_and(|q| q.contains("uploads")) {
            let body = format!(
                "<InitiateMultipartUploadResult><UploadId>{UPLOAD_ID}</UploadId>\
                 </InitiateMultipartUploadResult>"
            );
            (StatusCode::OK, body)
        } else {
            let body = "<Error><Code>InternalError</Code></Error>".to_owned();
            (StatusCode::INTERNAL_SERVER_ERROR, body)
        }
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, Router::new().fallback(answer))
            .await
            .unwrap();
    });
    endpoint
}

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The log of every test here. One recorder for the whole binary: a test without one would switch the
/// log lines off for a test that runs beside it.
fn recorded_log() -> Log {
    static LOG: LazyLock<Log> = LazyLock::new(|| {
        let log = Log::default();
        let writer = log.clone();
        // Every level, so a debug line added later is caught too.
        let subscriber = logging::subscriber(LevelFilter::TRACE, move || writer.clone());
        tracing::subscriber::set_global_default(subscriber).unwrap();
        log
    });
    LOG.clone()
}

#[tokio::test]
async fn a_part_url_never_reaches_the_log() {
    let log = recorded_log();
    let db = pg::TestDb::new().await;
    let app = App::new(&db.pool, Some(stub_s3().await)).await;

    let (url, failed) = {
        let (status, _, body) = app
            .call(
                "POST",
                "/v1/workspace/uploads/multipart",
                Some(start_body()),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        let started: Value = serde_json::from_str(&body).unwrap();
        let id = started["upload"]["blobId"].as_str().unwrap().to_owned();
        let upload = format!("/v1/blobs/multipart/{id}");

        let (status, _, body) = app
            .call(
                "POST",
                &format!("{upload}/parts"),
                Some(json!({ "partNumbers": [1] })),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        let urls: Value = serde_json::from_str(&body).unwrap();
        let url = urls["parts"][0]["url"].as_str().unwrap().to_owned();

        // Both ask the stub for the parts, which fails with the upload id in its request.
        let status_answer = app.call("GET", &upload, None).await;
        let complete_answer = app
            .call(
                "POST",
                &format!("{upload}/complete"),
                Some(json!({ "parts": [{ "partNumber": 1, "etag": "ab" }] })),
            )
            .await;
        (url, [status_answer, complete_answer])
    };

    assert!(url.contains(UPLOAD_ID), "{url}");
    let signature = url.split("X-Amz-Signature=").nth(1).unwrap();
    let signature = signature.split('&').next().unwrap();
    for (status, _, body) in failed {
        assert_eq!(status, 502, "{body}");
        assert!(!body.contains(UPLOAD_ID), "{body}");
    }
    let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    // The other test logs the same route with a 503.
    assert!(
        log.lines().any(|line| {
            line.contains("/v1/blobs/multipart/{id}/parts") && line.contains("\"status\":200")
        }),
        "the request was not logged: {log}"
    );
    assert!(
        log.contains("ListParts returned 500"),
        "the cause was not logged: {log}"
    );
    for secret in [UPLOAD_ID, signature, "X-Amz-"] {
        assert!(!log.contains(secret), "{secret} reached the log: {log}");
    }
    db.finish().await;
}
