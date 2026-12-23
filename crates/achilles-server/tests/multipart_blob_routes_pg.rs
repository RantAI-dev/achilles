#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `/v1/blobs/{id}` and the routes under it, on a blob uploaded in parts that is not `ready`: the
//! owner gets 409 `conflict` and the row stays. A pending single upload answers as before. Real
//! PostgreSQL; the store fails every call, so no answer here can come from storage.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "../../achilles-blobs/tests/support/unready.rs"]
mod unready;

use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly};
use achilles_blobs::{BlobService, BoxFuture, ListedPage, ObjectStore, StoreError, VerifiedObject};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::WebConfig;
use achilles_core::s3_config::S3Config;
use achilles_perm::PgPermissionService;
use achilles_server::{
    AppState, AuthState, OrgState, ProbeError, ReadinessProbe, build_app_with_org,
};
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use bytes::Bytes;
use http_body_util::BodyExt;
use tower::ServiceExt;
use uuid::Uuid;

use unready::{Unready, unready_blob};

const WEB_ORIGIN: &str = "http://web.allowed.test";

struct OkProbe;

impl ReadinessProbe for OkProbe {
    fn check_postgres(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ProbeError>> + Send + '_>>
    {
        Box::pin(async { Ok(()) })
    }
}

struct DeadStore;

fn dead<'a, T: Send + 'a>() -> BoxFuture<'a, Result<T, StoreError>> {
    Box::pin(async { Err(StoreError::Timeout) })
}

impl ObjectStore for DeadStore {
    fn head<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        dead()
    }

    fn copy<'a>(&'a self, _: &'a str, _: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        dead()
    }

    fn read_verified<'a>(
        &'a self,
        _: &'a str,
        _: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        dead()
    }

    fn delete<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        dead()
    }

    fn put<'a>(
        &'a self,
        _: &'a str,
        _: Bytes,
        _: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        dead()
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        _: &'a str,
        _: Bytes,
        _: &'a str,
        _: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        dead()
    }

    fn list_prefix<'a>(
        &'a self,
        _: &'a str,
        _: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        dead()
    }
}

struct App {
    router: Router,
    org: Uuid,
    owner: Uuid,
    cookie: String,
}

impl App {
    /// The router over one organization whose owner is signed in.
    async fn new(pool: &sqlx::PgPool) -> Self {
        let auth = Arc::new(AuthService::new(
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
        let client = ClientInfo {
            ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            user_agent: None,
        };
        let session = auth
            .accept_invite(&token, "strong-password-1234", None, &client)
            .await
            .unwrap();

        let perm: Arc<dyn achilles_perm::PermissionService> =
            Arc::new(PgPermissionService::new(pool.clone()));
        let config = S3Config {
            endpoint: "http://127.0.0.1:1".to_owned(),
            public_endpoint: "http://127.0.0.1:1".to_owned(),
            bucket: "unused".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "unused".to_owned(),
            secret_access_key: "unused".to_owned(),
            timeout: Duration::from_secs(5),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        };
        let blobs = Arc::new(BlobService::new(
            pool.clone(),
            perm.clone(),
            Arc::new(DeadStore),
            config,
        ));
        let auth = AuthState::new(
            auth,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: WEB_ORIGIN.to_owned(),
                trusted_proxies: Vec::new(),
            },
            true,
            Duration::from_secs(3600),
        );
        let router = build_app_with_org(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            OrgState::new(auth, pool.clone(), perm),
            Some(blobs),
        );
        Self {
            router,
            org: session.me.organization.id,
            owner: session.me.user.id,
            cookie: format!("achilles_session={}", session.token),
        }
    }

    /// The status and the error `code`, empty for a success.
    async fn call(&self, method: &str, path: &str) -> (u16, String) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("Origin", WEB_ORIGIN)
            .header("Cookie", &self.cookie)
            .body(Body::empty())
            .unwrap();
        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let code = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|json| json["error"]["code"].as_str().map(str::to_owned))
            .unwrap_or_default();
        (status, code)
    }
}

fn routes(id: Uuid) -> [(&'static str, String); 4] {
    let blob = format!("/v1/blobs/{id}");
    [
        ("GET", blob.clone()),
        ("POST", format!("{blob}/complete")),
        ("GET", format!("{blob}/download")),
        ("DELETE", blob),
    ]
}

#[tokio::test]
async fn an_unready_multipart_blob_answers_a_stranger_like_any_other_blob() {
    let db = pg::TestDb::new().await;
    let pool = db.pool.clone();
    let app = App::new(&pool).await;
    let single = unready_blob(&pool, app.org, app.owner, Unready::SinglePending).await;
    let parts = unready_blob(&pool, app.org, app.owner, Unready::Verifying).await;
    sqlx::query("DELETE FROM permission_tuples WHERE object_type = 'blob'")
        .execute(&pool)
        .await
        .unwrap();

    for ((method, path), (_, single_path)) in routes(parts).into_iter().zip(routes(single)) {
        let answer = app.call(method, &path).await;
        assert_ne!(answer.0, 409, "{method} {path} tells its state");
        assert_eq!(answer, app.call(method, &single_path).await, "{method}");
    }
    db.finish().await;
}

#[tokio::test]
async fn every_blob_route_answers_409_for_an_unready_multipart_blob() {
    let db = pg::TestDb::new().await;
    let pool = db.pool.clone();
    let app = App::new(&pool).await;
    let conflict = (409, "conflict".to_owned());

    // A digest may be known before the blob is ready; the status alone must refuse it.
    for (kind, digest) in Unready::MULTIPART
        .into_iter()
        .flat_map(|kind| [(kind, None), (kind, Some(vec![7_u8; 32]))])
    {
        let id = unready_blob(&pool, app.org, app.owner, kind).await;
        sqlx::query("UPDATE blobs SET sha256 = $2 WHERE id = $1")
            .bind(id)
            .bind(digest)
            .execute(&pool)
            .await
            .unwrap();
        for (method, path) in routes(id) {
            assert_eq!(
                app.call(method, &path).await,
                conflict,
                "{kind:?} {method} {path}"
            );
        }
        let status: String = sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(status, kind.status(), "{kind:?}");
    }

    let id = unready_blob(&pool, app.org, app.owner, Unready::SinglePending).await;
    let blob = format!("/v1/blobs/{id}");
    assert_eq!(app.call("GET", &blob).await, (200, String::new()));
    assert_eq!(app.call("GET", &format!("{blob}/download")).await, conflict);
    // The staged object cannot be deleted here; the cancel of a pending upload is a success anyway.
    assert_eq!(app.call("DELETE", &blob).await, (204, String::new()));
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
    db.finish().await;
}
