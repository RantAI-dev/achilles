#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `POST /v1/blobs/{id}/complete` runs to its end when the client drops the request: the
//! handler spawns the completion, so aborting the request future mid-flight (after the S3
//! copy, before the database commit) still leaves a ready blob, no orphaned final object
//! and no stranded quota reservation. Real PostgreSQL and real S3 (SeaweedFS) storage; the
//! pausing store wrapper only delays the read the copy is verified with.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly};
use achilles_blobs::{
    BlobService, BoxFuture, Caller, ListedPage, NewBlob, ObjectStore, S3ObjectStore, StoreError,
    VerifiedObject, content_disposition, staging_key,
};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::WebConfig;
use achilles_core::s3_config::S3Config;
use achilles_perm::PgPermissionService;
use achilles_server::{
    AppState, AuthState, CompleteTasks, OrgState, ProbeError, ReadinessProbe, ThumbnailTasks,
    build_app_with_org,
};
use achilles_workspace::storage::PgBlobQuotaGuard;
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use bytes::Bytes;
use http_body_util::BodyExt;
use sha2_011::{Digest, Sha256};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const ABORTED: usize = 30;

struct OkProbe;

impl ReadinessProbe for OkProbe {
    fn check_postgres(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ProbeError>> + Send + '_>>
    {
        Box::pin(async { Ok(()) })
    }
}

/// Same `TEST_S3_*` gate as the other real-S3 tests: skip locally when unset, never in CI.
fn real_s3_config() -> Option<S3Config> {
    let missing: Vec<&str> = [
        "TEST_S3_ENDPOINT",
        "TEST_S3_BUCKET",
        "TEST_S3_ACCESS_KEY_ID",
        "TEST_S3_SECRET_ACCESS_KEY",
    ]
    .iter()
    .copied()
    .filter(|name| std::env::var(name).map_or(true, |v| v.is_empty()))
    .collect();
    if !missing.is_empty() {
        let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty() && v != "false");
        if ci {
            panic!(
                "{} must be set for the blob complete disconnect test",
                missing.join(", ")
            );
        }
        eprintln!(
            "skipping blob complete disconnect test: missing {}",
            missing.join(", ")
        );
        return None;
    }
    let env_var = |name: &str| std::env::var(name).expect("checked present above");
    let endpoint = env_var("TEST_S3_ENDPOINT");
    Some(S3Config {
        endpoint: endpoint.clone(),
        public_endpoint: endpoint,
        bucket: env_var("TEST_S3_BUCKET"),
        region: "us-east-1".to_owned(),
        access_key_id: env_var("TEST_S3_ACCESS_KEY_ID"),
        secret_access_key: env_var("TEST_S3_SECRET_ACCESS_KEY"),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    })
}

/// Delegates to a real S3 store, holding `read_verified` (the step right after the copy)
/// until the test releases it, so the abort lands in the stranded window deterministically.
struct PausingStore {
    inner: Arc<S3ObjectStore>,
    entered: Arc<AtomicUsize>,
    panic_read: bool,
    release: Arc<tokio::sync::watch::Sender<bool>>,
    // Kept alive so `release_all` lands even after this store outlives its constructor.
    _release_open: tokio::sync::watch::Receiver<bool>,
}

impl PausingStore {
    fn entered_count(&self) -> usize {
        self.entered.load(Ordering::SeqCst)
    }

    fn release_all(&self) {
        let _ = self.release.send(true);
    }
}

impl ObjectStore for PausingStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        self.inner.head(key)
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.copy(from, to)
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            self.entered.fetch_add(1, Ordering::SeqCst);
            if self.panic_read {
                // Brief pause first, so a test can abort the request before the panic.
                let mut released = self.release.subscribe();
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    released.wait_for(|open| *open),
                )
                .await;
                panic!("PANIC_MARKER_BLOB_COMPLETE");
            }
            let mut released = self.release.subscribe();
            let _ = released.wait_for(|open| *open).await;
            self.inner.read_verified(key, max_bytes).await
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.delete(key)
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.put(key, bytes, content_type)
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner
            .put_with_content_disposition(key, bytes, content_type, content_disposition)
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        self.inner.list_prefix(prefix, continuation_token)
    }
}

/// An organization with one owner who is signed in: (org id, user id, session cookie).
async fn owner_session(pool: &PgPool, email: &str) -> (Uuid, Uuid, String) {
    let auth = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    };
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        &auth,
        OrgCreation::Bootstrap,
        Uuid::now_v7(),
        "Acme",
        Uuid::now_v7(),
        email,
        "Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
    let session = auth
        .accept_invite(&token, "strong-password-1234", None, &client)
        .await
        .unwrap();
    (
        session.me.organization.id,
        session.me.user.id,
        format!("achilles_session={}", session.token),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn thirty_aborted_completes_leave_no_orphan_object_or_stranded_reservation() {
    let Some(config) = real_s3_config() else {
        return;
    };
    let db = pg::TestDb::new().await;
    let pool = db.pool.clone();
    let (org_id, user_id, cookie) = owner_session(&pool, "owner@acme.test").await;

    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let inner = Arc::new(S3ObjectStore::new(&config).unwrap());
    let (release_tx, release_rx) = tokio::sync::watch::channel(false);
    let store = Arc::new(PausingStore {
        inner: inner.clone(),
        entered: Arc::new(AtomicUsize::new(0)),
        panic_read: false,
        release: Arc::new(release_tx),
        _release_open: release_rx,
    });
    let quota_guard = Arc::new(PgBlobQuotaGuard::new(
        1_000_000_000,
        achilles_server::storage_boot::quota_contributors(),
    ));
    let blobs = Arc::new(
        BlobService::new(pool.clone(), perm.clone(), store.clone(), config.clone())
            .with_quota_guard(quota_guard),
    );

    let caller = Caller {
        org_id,
        user_id,
        is_guest: false,
        request_id: None,
    };
    let mut blob_ids: Vec<Uuid> = Vec::new();
    let mut sizes: Vec<u64> = Vec::new();
    for i in 0..ABORTED {
        let bytes = format!("payload-{i}-{:0>64}", i).into_bytes();
        let size = u64::try_from(bytes.len()).unwrap();
        let filename = format!("file-{i}.txt");
        let created = blobs
            .create_with_quota(
                &caller,
                NewBlob {
                    filename: filename.clone(),
                    content_type: "text/plain".to_owned(),
                    size_bytes: i64::try_from(size).unwrap(),
                    sha256: hex::encode(Sha256::digest(&bytes)),
                },
            )
            .await
            .unwrap();
        inner
            .put_with_content_disposition(
                &staging_key(org_id, created.blob.id),
                Bytes::from(bytes),
                "text/plain",
                Some(&content_disposition(&filename)),
            )
            .await
            .unwrap();
        blob_ids.push(created.blob.id);
        sizes.push(size);
    }

    let auth_svc = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    let auth = AuthState::new(
        auth_svc,
        WebConfig {
            cors_allowed_origins: Vec::new(),
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        },
        true,
        Duration::from_secs(3600),
    );
    // The bound under test here is the abort, not the per-person cap (its own tests
    // cover that), so this count allows all 30 for one person.
    let complete_tasks = CompleteTasks::with_limits(256, 64);
    let org_state =
        OrgState::new(auth, pool.clone(), perm).with_complete_tasks(complete_tasks.clone());
    let app = build_app_with_org(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org_state,
        Some(blobs.clone()),
    );

    // Fire every complete, then drop each request future while its copy is already made
    // and its verification read is paused: the exact window that strands the final object.
    let mut requests = Vec::new();
    for id in &blob_ids {
        let app = app.clone();
        let cookie = cookie.clone();
        let request = Request::builder()
            .method("POST")
            .uri(format!("/v1/blobs/{id}/complete"))
            .header("Origin", WEB_ORIGIN)
            .header("Cookie", cookie)
            .body(Body::empty())
            .unwrap();
        requests.push(tokio::spawn(async move { app.oneshot(request).await }));
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while store.entered_count() < ABORTED {
        assert!(
            tokio::time::Instant::now() < deadline,
            "only {} completes reached the paused read",
            store.entered_count()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    for request in requests {
        request.abort();
        let _ = request.await;
    }
    store.release_all();

    // The ready commit becomes visible before the staging delete ends, so wait for the
    // completion count itself to reach zero before looking at storage.
    tokio::time::timeout(Duration::from_secs(30), complete_tasks.wait())
        .await
        .expect("all detached completions end");

    // The detached work lands every completion without any client left to answer.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let ready: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM blobs WHERE org_id = $1 AND status = 'ready' AND id = ANY($2)",
        )
        .bind(org_id)
        .bind(&blob_ids)
        .fetch_one(&pool)
        .await
        .unwrap();
        if ready == i64::try_from(ABORTED).unwrap() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "only {ready} of {ABORTED} aborted completes became ready"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Every row points at a stored final object, the staging objects are gone, and the
    // bucket holds exactly those objects under this org: nothing without a row.
    let mut referenced: HashSet<String> = HashSet::new();
    for (id, size) in blob_ids.iter().zip(&sizes) {
        let (status, storage_key): (String, Option<String>) =
            sqlx::query_as("SELECT status, storage_key FROM blobs WHERE id = $1 AND org_id = $2")
                .bind(id)
                .bind(org_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "ready");
        let key = storage_key.expect("a ready blob names its final object");
        assert_eq!(inner.head(&key).await.unwrap(), Some(*size));
        assert_eq!(inner.head(&staging_key(org_id, *id)).await.unwrap(), None);
        referenced.insert(key);
    }
    let mut stored: HashSet<String> = HashSet::new();
    let mut token: Option<String> = None;
    loop {
        let page = inner
            .list_prefix(&format!("blobs/{org_id}/"), token.as_deref())
            .await
            .unwrap();
        for object in page.objects {
            stored.insert(object.key);
        }
        token = page.next_continuation_token;
        if token.is_none() {
            break;
        }
    }
    assert_eq!(
        stored, referenced,
        "stored objects and blob rows must agree"
    );

    // No reservation is stranded at its upload TTL: each was extended on completion.
    let extended: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_upload_reservations \
         WHERE org_id = $1 AND blob_id = ANY($2) \
           AND expires_at > now() + interval '50 minutes'",
    )
    .bind(org_id)
    .bind(&blob_ids)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(extended, i64::try_from(ABORTED).unwrap());

    let uploaded_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = ANY($1) AND action = 'blob.uploaded'",
    )
    .bind(&blob_ids)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(uploaded_audits, i64::try_from(ABORTED).unwrap());

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shutdown_waits_for_each_count() {
    let Some(config) = real_s3_config() else {
        return;
    };
    let db = pg::TestDb::new().await;
    let pool = db.pool.clone();
    let (org_id, user_id, cookie) = owner_session(&pool, "owner@acme.test").await;

    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let inner = Arc::new(S3ObjectStore::new(&config).unwrap());
    let (release_tx, release_rx) = tokio::sync::watch::channel(false);
    let store = Arc::new(PausingStore {
        inner: inner.clone(),
        entered: Arc::new(AtomicUsize::new(0)),
        panic_read: false,
        release: Arc::new(release_tx),
        _release_open: release_rx,
    });
    let quota_guard = Arc::new(PgBlobQuotaGuard::new(
        1_000_000_000,
        achilles_server::storage_boot::quota_contributors(),
    ));
    let blobs = Arc::new(
        BlobService::new(pool.clone(), perm.clone(), store.clone(), config)
            .with_quota_guard(quota_guard),
    );
    let caller = Caller {
        org_id,
        user_id,
        is_guest: false,
        request_id: None,
    };
    let bytes = b"shutdown payload".to_vec();
    let filename = "shutdown.txt";
    let created = blobs
        .create_with_quota(
            &caller,
            NewBlob {
                filename: filename.to_owned(),
                content_type: "text/plain".to_owned(),
                size_bytes: i64::try_from(bytes.len()).unwrap(),
                sha256: hex::encode(Sha256::digest(&bytes)),
            },
        )
        .await
        .unwrap();
    inner
        .put_with_content_disposition(
            &staging_key(org_id, created.blob.id),
            Bytes::from(bytes),
            "text/plain",
            Some(&content_disposition(filename)),
        )
        .await
        .unwrap();

    let auth_svc = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    let auth = AuthState::new(
        auth_svc,
        WebConfig {
            cors_allowed_origins: Vec::new(),
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        },
        true,
        Duration::from_secs(3600),
    );
    // The counts boot passes to both states and waits on itself at shutdown.
    let complete_tasks = CompleteTasks::default();
    let thumbnail_tasks = ThumbnailTasks::default();
    let org_state = OrgState::new(auth, pool.clone(), perm)
        .with_thumbnail_tasks(thumbnail_tasks.clone())
        .with_complete_tasks(complete_tasks.clone());
    let app = build_app_with_org(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org_state,
        Some(blobs),
    );

    let request = Request::builder()
        .method("POST")
        .uri(format!("/v1/blobs/{}/complete", created.blob.id))
        .header("Origin", WEB_ORIGIN)
        .header("Cookie", cookie)
        .body(Body::empty())
        .unwrap();
    let request_handle = tokio::spawn(async move { app.oneshot(request).await });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while store.entered_count() < 1 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the completion never paused"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    request_handle.abort();
    let _ = request_handle.await;

    // Shutdown must not finish while either count still has work running.
    let thumbnail_holder = thumbnail_tasks.start(Uuid::now_v7()).unwrap();
    let waiting = {
        let complete_tasks = complete_tasks.clone();
        tokio::spawn(async move { complete_tasks.wait().await })
    };
    let thumbnail_waiting = {
        let thumbnail_tasks = thumbnail_tasks.clone();
        tokio::spawn(async move { thumbnail_tasks.wait().await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !waiting.is_finished(),
        "shutdown finished under a running completion"
    );
    assert!(
        !thumbnail_waiting.is_finished(),
        "shutdown finished under a thumbnail"
    );

    drop(thumbnail_holder);
    tokio::time::timeout(Duration::from_secs(5), thumbnail_waiting)
        .await
        .expect("the thumbnail wait ends with its holder")
        .unwrap();
    assert!(
        !waiting.is_finished(),
        "the completion wait must outlive the thumbnail wait"
    );

    store.release_all();
    tokio::time::timeout(Duration::from_secs(10), waiting)
        .await
        .expect("shutdown ends once the completion lands")
        .unwrap();

    let status: String =
        sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1 AND org_id = $2")
            .bind(created.blob.id)
            .bind(org_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(status, "ready");

    db.finish().await;
}

/// Router, database and storage for the limit tests, with both detached-task counts
/// wired exactly as boot wires them.
struct LimitFixture {
    db: pg::TestDb,
    pool: PgPool,
    org_id: Uuid,
    cookie: String,
    caller: Caller,
    blobs: Arc<BlobService>,
    inner: Arc<S3ObjectStore>,
    store: Arc<PausingStore>,
    app: Router,
}

impl LimitFixture {
    async fn new(thumbnail_tasks: ThumbnailTasks, complete_tasks: CompleteTasks) -> Option<Self> {
        Self::new_with_timeout(
            thumbnail_tasks,
            complete_tasks,
            Duration::from_secs(30),
            false,
        )
        .await
    }

    async fn new_with_timeout(
        thumbnail_tasks: ThumbnailTasks,
        complete_tasks: CompleteTasks,
        timeout: Duration,
        panic_read: bool,
    ) -> Option<Self> {
        let mut config = real_s3_config()?;
        config.timeout = timeout;
        let db = pg::TestDb::new().await;
        let pool = db.pool.clone();
        let (org_id, user_id, cookie) = owner_session(&pool, "owner@acme.test").await;
        let perm: Arc<dyn achilles_perm::PermissionService> =
            Arc::new(PgPermissionService::new(pool.clone()));
        let inner = Arc::new(S3ObjectStore::new(&config).unwrap());
        let (release_tx, release_rx) = tokio::sync::watch::channel(false);
        let store = Arc::new(PausingStore {
            inner: inner.clone(),
            entered: Arc::new(AtomicUsize::new(0)),
            panic_read,
            release: Arc::new(release_tx),
            _release_open: release_rx,
        });
        let quota_guard = Arc::new(PgBlobQuotaGuard::new(
            1_000_000_000,
            achilles_server::storage_boot::quota_contributors(),
        ));
        let blobs = Arc::new(
            BlobService::new(pool.clone(), perm.clone(), store.clone(), config)
                .with_quota_guard(quota_guard),
        );
        let auth_svc = Arc::new(AuthService::new(
            pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let auth = AuthState::new(
            auth_svc,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: WEB_ORIGIN.to_owned(),
                trusted_proxies: Vec::new(),
            },
            true,
            Duration::from_secs(3600),
        );
        let org_state = OrgState::new(auth, pool.clone(), perm)
            .with_thumbnail_tasks(thumbnail_tasks)
            .with_complete_tasks(complete_tasks);
        let app = build_app_with_org(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            org_state,
            Some(blobs.clone()),
        );
        Some(Self {
            db,
            pool,
            org_id,
            cookie,
            caller: Caller {
                org_id,
                user_id,
                is_guest: false,
                request_id: None,
            },
            blobs,
            inner,
            store,
            app,
        })
    }

    async fn new_blob(&self, filename: &str, bytes: &[u8]) -> Uuid {
        let created = self
            .blobs
            .create_with_quota(
                &self.caller,
                NewBlob {
                    filename: filename.to_owned(),
                    content_type: "text/plain".to_owned(),
                    size_bytes: i64::try_from(bytes.len()).unwrap(),
                    sha256: hex::encode(Sha256::digest(bytes)),
                },
            )
            .await
            .unwrap();
        self.inner
            .put_with_content_disposition(
                &staging_key(self.org_id, created.blob.id),
                Bytes::copy_from_slice(bytes),
                "text/plain",
                Some(&content_disposition(filename)),
            )
            .await
            .unwrap();
        created.blob.id
    }

    fn complete_request(&self, id: Uuid) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri(format!("/v1/blobs/{id}/complete"))
            .header("Origin", WEB_ORIGIN)
            .header("Cookie", self.cookie.clone())
            .body(Body::empty())
            .unwrap()
    }

    async fn blob_status(&self, id: Uuid) -> String {
        sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1 AND org_id = $2")
            .bind(id)
            .bind(self.org_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn complete_runs_while_the_thumbnail_limit_is_full() {
    // The per-organization share is lifted here: this test fills the server-wide total.
    let thumbnail_tasks = ThumbnailTasks::with_limits(64, 64);
    let complete_tasks = CompleteTasks::default();
    let Some(f) = LimitFixture::new(thumbnail_tasks.clone(), complete_tasks.clone()).await else {
        return;
    };
    let _held_thumbnails: Vec<_> = (0..64)
        .map(|_| thumbnail_tasks.start(Uuid::now_v7()).unwrap())
        .collect();
    assert!(
        thumbnail_tasks.start(Uuid::now_v7()).is_none(),
        "the thumbnail limit is full"
    );
    drop(complete_tasks.start((f.org_id, f.caller.user_id)).unwrap());

    let id = f.new_blob("isolated.txt", b"isolation payload").await;
    let request_handle = {
        let app = f.app.clone();
        let request = f.complete_request(id);
        tokio::spawn(async move { app.oneshot(request).await })
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while f.store.entered_count() < 1 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the completion never paused"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    request_handle.abort();
    let _ = request_handle.await;
    f.store.release_all();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while f.blob_status(id).await != "ready" {
        assert!(
            tokio::time::Instant::now() < deadline,
            "a complete under full thumbnails never landed"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn complete_past_its_limit_gets_503_and_a_later_complete_succeeds() {
    let thumbnail_tasks = ThumbnailTasks::default();
    let complete_tasks = CompleteTasks::default();
    let Some(f) = LimitFixture::new(thumbnail_tasks.clone(), complete_tasks.clone()).await else {
        return;
    };
    let mut held_completions: Vec<_> = (0..256)
        .map(|i| {
            complete_tasks
                .start((f.org_id, Uuid::from_u128(u128::try_from(i).unwrap() + 1)))
                .unwrap()
        })
        .collect();
    assert!(
        complete_tasks
            .start((f.org_id, Uuid::from_u128(9999)))
            .is_none(),
        "the completion limit is full"
    );
    drop(thumbnail_tasks.start(Uuid::now_v7()).unwrap());

    let id = f.new_blob("saturated.txt", b"saturation payload").await;
    let response = f.app.clone().oneshot(f.complete_request(id)).await.unwrap();
    assert_eq!(
        response.status(),
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(response.headers().get("Retry-After").unwrap(), "5");
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["error"]["code"], "unavailable");
    assert_eq!(f.blob_status(id).await, "pending");

    held_completions.pop();
    f.store.release_all();
    let response = f.app.clone().oneshot(f.complete_request(id)).await.unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    assert_eq!(f.blob_status(id).await, "ready");
    f.db.finish().await;
}

/// Process-wide log capture, installed once; lines are picked out by request id.
#[derive(Clone)]
struct CaptureWriter(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for CaptureWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for CaptureWriter {
    type Writer = Self;

    fn make_writer(&'a self) -> Self {
        self.clone()
    }
}

fn capture_sink() -> Arc<Mutex<Vec<u8>>> {
    static CAPTURE: std::sync::OnceLock<Arc<Mutex<Vec<u8>>>> = std::sync::OnceLock::new();
    CAPTURE
        .get_or_init(|| Arc::new(Mutex::new(Vec::new())))
        .clone()
}

fn install_log_capture() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let sink = capture_sink();
        let subscriber = achilles_server::logging::subscriber(
            tracing::level_filters::LevelFilter::INFO,
            move || CaptureWriter(sink.clone()),
        );
        let _ = tracing::subscriber::set_global_default(subscriber);
    });
}

fn error_log_lines(request_id: &str) -> Vec<serde_json::Value> {
    let sink = capture_sink();
    let text = String::from_utf8(sink.lock().unwrap().clone()).unwrap();
    text.lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|value| value["level"] == "error" && value["request_id"] == request_id)
        .collect()
}

async fn wait_error_lines(request_id: &str, expected: usize) -> Vec<serde_json::Value> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let lines = error_log_lines(request_id);
        if lines.len() >= expected {
            return lines;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "only {} failure lines for {request_id}",
            lines.len()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn final_object_count(f: &LimitFixture, id: Uuid) -> usize {
    let mut count = 0;
    let mut token: Option<String> = None;
    loop {
        let page = f
            .inner
            .list_prefix(&format!("blobs/{}/{id}/", f.org_id), token.as_deref())
            .await
            .unwrap();
        count += page.objects.len();
        token = page.next_continuation_token;
        if token.is_none() {
            break;
        }
    }
    count
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timed_out_completion_leaves_no_final_object_and_logs_once() {
    install_log_capture();
    let Some(f) = LimitFixture::new_with_timeout(
        ThumbnailTasks::default(),
        CompleteTasks::default(),
        Duration::from_millis(500),
        false,
    )
    .await
    else {
        return;
    };

    // Connected client: the timeout answers 504 and the middleware logs it once.
    let connected_id = f.new_blob("connected.txt", b"connected payload").await;
    let connected_rid = format!("connected-timeout-{}", Uuid::now_v7());
    let mut request = f.complete_request(connected_id);
    request
        .headers_mut()
        .insert("x-request-id", connected_rid.parse().unwrap());
    let response = f.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::GATEWAY_TIMEOUT);
    let lines = wait_error_lines(&connected_rid, 1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(error_log_lines(&connected_rid).len(), 1, "{lines:?}");
    assert_eq!(lines[0]["level"], "error");
    assert_eq!(lines[0]["code"], "timeout");
    assert_eq!(f.blob_status(connected_id).await, "pending");
    assert_eq!(final_object_count(&f, connected_id).await, 0);

    // Detached client: abort during the paused verification read. The storage timeout
    // fires inside the task; the copied final object is removed, the blob stays
    // pending, and the task logs the failure once itself.
    let detached_id = f.new_blob("detached.txt", b"detached payload").await;
    let detached_rid = format!("detached-timeout-{}", Uuid::now_v7());
    let entered_before = f.store.entered_count();
    let mut request = f.complete_request(detached_id);
    request
        .headers_mut()
        .insert("x-request-id", detached_rid.parse().unwrap());
    let app = f.app.clone();
    let request_handle = tokio::spawn(async move { app.oneshot(request).await });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while f.store.entered_count() <= entered_before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the completion never paused"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    request_handle.abort();
    let _ = request_handle.await;

    let lines = wait_error_lines(&detached_rid, 1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(error_log_lines(&detached_rid).len(), 1, "{lines:?}");
    assert_eq!(lines[0]["level"], "error");
    assert_eq!(lines[0]["code"], "timeout");
    assert_eq!(f.blob_status(detached_id).await, "pending");
    assert_eq!(final_object_count(&f, detached_id).await, 0);
    assert_eq!(
        f.inner
            .head(&staging_key(f.org_id, detached_id))
            .await
            .unwrap(),
        Some(16)
    );
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn panicking_store_answers_500_without_panic_text() {
    install_log_capture();
    let Some(f) = LimitFixture::new_with_timeout(
        ThumbnailTasks::default(),
        CompleteTasks::default(),
        Duration::from_secs(30),
        true,
    )
    .await
    else {
        return;
    };
    let id = f.new_blob("panic.txt", b"panic payload").await;
    let rid = format!("connected-panic-{}", Uuid::now_v7());
    let mut request = f.complete_request(id);
    request
        .headers_mut()
        .insert("x-request-id", rid.parse().unwrap());
    let response = f.app.clone().oneshot(request).await.unwrap();
    assert_eq!(
        response.status(),
        axum::http::StatusCode::INTERNAL_SERVER_ERROR
    );
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&body);
    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(parsed["error"]["code"], "internal");
    assert!(
        !text.contains("PANIC_MARKER_BLOB_COMPLETE"),
        "panic text leaked into the response: {text}"
    );
    assert_eq!(f.blob_status(id).await, "pending");
    assert_eq!(
        final_object_count(&f, id).await,
        0,
        "the panic after the copy must remove the copied final object"
    );
    let lines = wait_error_lines(&rid, 1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(error_log_lines(&rid).len(), 1, "{lines:?}");
    assert_eq!(lines[0]["level"], "error");
    assert_eq!(lines[0]["code"], "internal");
    assert!(!lines[0].to_string().contains("PANIC_MARKER_BLOB_COMPLETE"));
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn detached_panic_logs_once_with_the_request_id() {
    install_log_capture();
    let Some(f) = LimitFixture::new_with_timeout(
        ThumbnailTasks::default(),
        CompleteTasks::default(),
        Duration::from_secs(30),
        true,
    )
    .await
    else {
        return;
    };
    let id = f.new_blob("detached-panic.txt", b"detached panic").await;
    let rid = format!("detached-panic-{}", Uuid::now_v7());
    let mut request = f.complete_request(id);
    request
        .headers_mut()
        .insert("x-request-id", rid.parse().unwrap());
    let app = f.app.clone();
    let request_handle = tokio::spawn(async move { app.oneshot(request).await });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while f.store.entered_count() < 1 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the completion never paused"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    request_handle.abort();
    let _ = request_handle.await;

    let lines = wait_error_lines(&rid, 1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(error_log_lines(&rid).len(), 1, "{lines:?}");
    assert_eq!(lines[0]["level"], "error");
    assert_eq!(lines[0]["code"], "internal");
    assert!(!lines[0].to_string().contains("PANIC_MARKER_BLOB_COMPLETE"));
    assert_eq!(f.blob_status(id).await, "pending");
    assert_eq!(final_object_count(&f, id).await, 0);
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn seventeenth_complete_for_one_person_is_refused_and_slots_return() {
    let Some(f) = LimitFixture::new(ThumbnailTasks::default(), CompleteTasks::default()).await
    else {
        return;
    };
    let id = f.new_blob("same-person.txt", b"same person payload").await;

    // Sixteen completions for this person run at once (paused after their copies).
    let entered_before = f.store.entered_count();
    let mut handles = Vec::new();
    for _ in 0..16 {
        let app = f.app.clone();
        let request = f.complete_request(id);
        handles.push(tokio::spawn(async move { app.oneshot(request).await }));
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while f.store.entered_count() < entered_before + 16 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "not all 16 completions paused"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // The 17th for the same person is refused at the bound.
    let refused = tokio::time::timeout(
        Duration::from_secs(10),
        f.app.clone().oneshot(f.complete_request(id)),
    )
    .await
    .expect("the 17th complete is refused at once")
    .unwrap();
    assert_eq!(
        refused.status(),
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(refused.headers().get("Retry-After").unwrap(), "5");
    let body = refused.into_body().collect().await.unwrap().to_bytes();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["error"]["code"], "unavailable");

    // Another person (a second org owner on the same app) still completes.
    let (org2, user2, cookie2) = owner_session(&f.pool, "second@acme.test").await;
    let caller2 = Caller {
        org_id: org2,
        user_id: user2,
        is_guest: false,
        request_id: None,
    };
    let bytes2 = b"second person payload".to_vec();
    let created2 = f
        .blobs
        .create_with_quota(
            &caller2,
            NewBlob {
                filename: "second.txt".to_owned(),
                content_type: "text/plain".to_owned(),
                size_bytes: i64::try_from(bytes2.len()).unwrap(),
                sha256: hex::encode(Sha256::digest(&bytes2)),
            },
        )
        .await
        .unwrap();
    f.inner
        .put_with_content_disposition(
            &staging_key(org2, created2.blob.id),
            Bytes::from(bytes2),
            "text/plain",
            Some(&content_disposition("second.txt")),
        )
        .await
        .unwrap();
    let request2 = Request::builder()
        .method("POST")
        .uri(format!("/v1/blobs/{}/complete", created2.blob.id))
        .header("Origin", WEB_ORIGIN)
        .header("Cookie", cookie2)
        .body(Body::empty())
        .unwrap();
    let app2 = f.app.clone();
    let handle2 = tokio::spawn(async move { app2.oneshot(request2).await });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while f.store.entered_count() < entered_before + 17 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the second person's completion never started"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    f.store.release_all();
    for handle in handles {
        let response = handle.await.unwrap().unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
    }
    let response2 = handle2.await.unwrap().unwrap();
    assert_eq!(response2.status(), axum::http::StatusCode::OK);
    assert_eq!(f.blob_status(id).await, "ready");

    // Slots come back after success: the same person completes again at once.
    let again = f.app.clone().oneshot(f.complete_request(id)).await.unwrap();
    assert_eq!(again.status(), axum::http::StatusCode::OK);

    // Slots come back after an error: a missing staging object answers 409 twice,
    // never the bound's 503.
    let missing_id = f.new_blob("missing.txt", b"missing payload").await;
    f.inner
        .delete(&staging_key(f.org_id, missing_id))
        .await
        .unwrap();
    for _ in 0..2 {
        let response = f
            .app
            .clone()
            .oneshot(f.complete_request(missing_id))
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::CONFLICT);
    }
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn per_person_slot_returns_after_a_panic() {
    // Limit one: a leaked permit would refuse the second complete with 503 instead.
    let Some(f) = LimitFixture::new_with_timeout(
        ThumbnailTasks::default(),
        CompleteTasks::with_limits(256, 1),
        Duration::from_secs(30),
        true,
    )
    .await
    else {
        return;
    };
    let id = f.new_blob("panic-slot.txt", b"panic slot payload").await;
    for _ in 0..2 {
        let response = f.app.clone().oneshot(f.complete_request(id)).await.unwrap();
        assert_eq!(
            response.status(),
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "a panicked completion frees its per-person slot"
        );
    }
    f.db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn per_person_limit_one_frees_after_success_and_error() {
    // Limit one: a leaked permit after success or error would refuse the next with 503.
    let Some(f) = LimitFixture::new_with_timeout(
        ThumbnailTasks::default(),
        CompleteTasks::with_limits(256, 1),
        Duration::from_secs(30),
        false,
    )
    .await
    else {
        return;
    };
    f.store.release_all();
    let id = f.new_blob("limit-one.txt", b"limit one payload").await;
    for _ in 0..2 {
        let response = f.app.clone().oneshot(f.complete_request(id)).await.unwrap();
        assert_eq!(
            response.status(),
            axum::http::StatusCode::OK,
            "a successful completion frees its per-person slot"
        );
    }
    let missing_id = f
        .new_blob("limit-one-missing.txt", b"missing payload")
        .await;
    f.inner
        .delete(&staging_key(f.org_id, missing_id))
        .await
        .unwrap();
    for _ in 0..2 {
        let response = f
            .app
            .clone()
            .oneshot(f.complete_request(missing_id))
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            axum::http::StatusCode::CONFLICT,
            "a failed completion frees its per-person slot"
        );
    }
    f.db.finish().await;
}
