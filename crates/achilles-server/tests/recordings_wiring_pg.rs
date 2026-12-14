#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for W3-9 server recording wiring:
//! 1. `PgActiveEgressKeys` with `run_egress_gc_once_with_config` across all recording states.
//! 2. `BlobServiceRecordingStore` driving `processing -> ready` with an unshared blob refused by
//!    `/v1/blobs/{id}/download`.
//! 3. Missing/non-MP4 objects fail, while unavailable/conflict store errors retry.
//! 4. Signed `egress_ended` webhook wakes the hash worker immediately (well before 30 s poll).
//! 5. Shutdown during a long verify ends promptly and gives back the attempt.
//! 6. Server binary `/v1/auth/me` capability `meetings.recording` with flag on/off and clean SIGTERM.
//! 7. Server binary runs the comparing task, the hash worker and the cleanup loop, with flag on/off.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, TcpListener as StdTcpListener, TcpStream as StdTcpStream};
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, OrgRole};
use achilles_blobs::{
    BlobService, BoxFuture, EgressGcConfig, EgressGcDeps, ListedObject, ListedPage, ObjectStore,
    StoreError, VerifiedObject, run_egress_gc_once_with_config, sniff::SNIFF_PREFIX_BYTES,
};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{LiveKitKeys, S3Config, WebConfig};
use achilles_meetings::livekit::{NoopMediaPlane, WebhookVerifier};
use achilles_meetings::recordings_for_test::{
    NewRecording, ProcessingInput, insert_starting, to_failed, to_processing, to_ready,
    to_recording, to_stopping,
};
use achilles_meetings::{
    Caller as MeetingCaller, CreateMeetingInput, HashOutcome, MediaPlane, MeetingService,
    RecordingEndReason, RecordingHashDeps, RecordingWakes, hash_once, run_recording_hash_worker,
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
use achilles_realtime::ticket::TicketSettings;
use achilles_server::recordings::{BlobServiceRecordingStore, PgActiveEgressKeys};
use achilles_server::{
    AppState, AuthState, CAPABILITIES, CallsState, ChatState, LiveKitWebhookState, MeetingsState,
    NotificationsState, OrgState, ProbeError, ReadinessProbe, WsState, build_app_with_meetings,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use base64ct::{Base64, Base64UrlUnpadded, Encoding};
use bytes::Bytes;
use hmac::{Hmac, KeyInit, Mac};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sha2_011::{Digest, Sha256};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{Notify, watch};
use tower::ServiceExt;
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use db_guard::{DbGuard, finish_all};

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const WEB_ORIGIN: &str = "http://web.allowed.test";
const LIVEKIT_API_KEY: &str = "test-livekit-key";
const LIVEKIT_API_SECRET: &str = "test-livekit-secret-at-least-32-bytes-long";

struct TestDb {
    admin: PgPool,
    pool: PgPool,
    name: String,
    guard: DbGuard,
}

impl TestDb {
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .expect("connect to TEST_DATABASE_URL");
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        let mut guard = DbGuard::new(options);
        guard.track(name.clone());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create the test database");
        let db_url = {
            let opts = PgConnectOptions::from_str(&url).unwrap();
            opts.database(&name).to_url_lossy().to_string()
        };
        let pool = PgPoolOptions::new()
            .max_connections(6)
            .connect(&db_url)
            .await
            .expect("connect to test db");
        let out = Command::new(BIN)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("DATABASE_URL", &db_url)
            .arg("migrate")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("run migrate");
        assert_eq!(
            out.status.code(),
            Some(0),
            "migrate failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        Self {
            admin,
            pool,
            name,
            guard,
        }
    }

    fn url(&self) -> String {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        options.database(&self.name).to_url_lossy().to_string()
    }

    async fn finish(self) {
        self.pool.close().await;
        self.admin.close().await;
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("reconnect to TEST_DATABASE_URL");
        let mut guard = self.guard;
        finish_all(&mut guard, &admin).await;
        admin.close().await;
    }
}

#[derive(Default)]
struct FakeStoreState {
    objects: HashMap<String, Vec<u8>>,
    last_modified_ms: HashMap<String, i64>,
    fail_reads: VecDeque<StoreError>,
    head_overrides: HashMap<String, u64>,
    read_pause: Option<(Arc<Notify>, Arc<Notify>)>,
    deletes: Vec<String>,
}

#[derive(Clone, Default)]
struct FakeObjectStore {
    state: Arc<Mutex<FakeStoreState>>,
}

impl FakeObjectStore {
    fn put_bytes(&self, key: &str, bytes: &[u8], last_modified_ms: i64) {
        let mut g = self.state.lock().unwrap();
        g.objects.insert(key.to_owned(), bytes.to_vec());
        g.last_modified_ms.insert(key.to_owned(), last_modified_ms);
    }

    fn contains(&self, key: &str) -> bool {
        self.state.lock().unwrap().objects.contains_key(key)
    }

    fn push_read_failure(&self, err: StoreError) {
        self.state.lock().unwrap().fail_reads.push_back(err);
    }

    fn set_head_override(&self, key: &str, len: u64) {
        self.state
            .lock()
            .unwrap()
            .head_overrides
            .insert(key.to_owned(), len);
    }

    fn clear_head_override(&self, key: &str) {
        self.state.lock().unwrap().head_overrides.remove(key);
    }

    fn arm_read_pause(&self) -> (Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        self.state.lock().unwrap().read_pause = Some((Arc::clone(&entered), Arc::clone(&release)));
        (entered, release)
    }
}

impl ObjectStore for FakeObjectStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            let g = self.state.lock().unwrap();
            if let Some(&len) = g.head_overrides.get(key) {
                return Ok(Some(len));
            }
            Ok(g.objects.get(key).map(|bytes| bytes.len() as u64))
        })
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut g = self.state.lock().unwrap();
            let Some(bytes) = g.objects.get(from).cloned() else {
                return Err(StoreError::Missing);
            };
            g.objects.insert(to.to_owned(), bytes);
            Ok(())
        })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            let pause = self.state.lock().unwrap().read_pause.take();
            if let Some((entered, release)) = pause {
                entered.notify_one();
                release.notified().await;
            }
            let mut g = self.state.lock().unwrap();
            if let Some(err) = g.fail_reads.pop_front() {
                return Err(err);
            }
            let Some(bytes) = g.objects.get(key) else {
                return Err(StoreError::Missing);
            };
            let cap_u64 = max_bytes.saturating_add(1);
            let limit = usize::try_from(cap_u64).unwrap_or(usize::MAX);
            let taken = &bytes[..bytes.len().min(limit)];
            let sha256: [u8; 32] = Sha256::digest(taken).into();
            Ok(VerifiedObject {
                length: taken.len() as u64,
                sha256,
                prefix: taken[..taken.len().min(SNIFF_PREFIX_BYTES)].to_vec(),
                content_type: Some("video/mp4".to_owned()),
                content_disposition: None,
            })
        })
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        _continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        Box::pin(async move {
            let g = self.state.lock().unwrap();
            let mut objects: Vec<ListedObject> = g
                .objects
                .iter()
                .filter(|(k, _)| k.starts_with(prefix))
                .map(|(k, bytes)| ListedObject {
                    key: k.clone(),
                    last_modified_ms: g.last_modified_ms.get(k).copied().unwrap_or(0),
                    size: bytes.len() as u64,
                })
                .collect();
            objects.sort_by(|a, b| a.key.cmp(&b.key));
            Ok(ListedPage {
                objects,
                next_continuation_token: None,
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut g = self.state.lock().unwrap();
            g.deletes.push(key.to_owned());
            g.objects.remove(key);
            Ok(())
        })
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.state
                .lock()
                .unwrap()
                .objects
                .insert(key.to_owned(), bytes.to_vec());
            Ok(())
        })
    }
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
        _conn: &'a mut sqlx::PgConnection,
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

fn mp4_sample() -> Vec<u8> {
    let mut bytes = vec![0u8; 128];
    bytes[4..8].copy_from_slice(b"ftyp");
    bytes[8..12].copy_from_slice(b"isom");
    bytes
}

fn test_s3_config() -> S3Config {
    S3Config {
        endpoint: "http://127.0.0.1:8333".to_owned(),
        public_endpoint: "http://127.0.0.1:8333".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout: Duration::from_secs(10),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 10 * 1024 * 1024,
    }
}

fn recording_key(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

fn test_auth_service(pool: PgPool) -> Arc<AuthService> {
    Arc::new(AuthService::new(
        pool,
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ))
}

async fn setup_org_host_and_meeting(
    pool: &PgPool,
    auth_svc: &Arc<AuthService>,
) -> (Uuid, Uuid, Uuid, String, i32, String) {
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    };
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        auth_svc,
        OrgCreation::Bootstrap,
        Uuid::now_v7(),
        "RecordingOrg",
        Uuid::now_v7(),
        "host@acme.test",
        "Host",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
    let session = auth_svc
        .accept_invite(&token, "strong-password-1234", None, &client)
        .await
        .unwrap();
    let cookie = format!("achilles_session={}", session.token);

    let org_id = session.me.organization.id;
    let host_id = session.me.user.id;
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    let media: Arc<dyn MediaPlane> = Arc::new(NoopMediaPlane::new(None));
    let svc = MeetingService::new(
        pool.clone(),
        perm,
        Some(media),
        "ws://127.0.0.1:7880".to_owned(),
    );
    let caller = MeetingCaller {
        user_id: host_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let detail = svc
        .create_meeting(
            &caller,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Wiring Test".to_owned(),
                participant_ids: Vec::new(),
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let joined = svc.join_meeting(&caller, detail.meeting.id).await.unwrap();
    let session_number: i32 =
        sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
            .bind(detail.meeting.id)
            .fetch_one(pool)
            .await
            .unwrap();

    (
        org_id,
        host_id,
        detail.meeting.id,
        joined.room_name,
        session_number,
        cookie,
    )
}

fn build_router_for_test(
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    blobs: Option<Arc<BlobService>>,
    webhook_verifier: Option<WebhookVerifier>,
    wakes: RecordingWakes,
) -> Router {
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
    .with_capabilities(CAPABILITIES.iter().map(|s| (*s).to_owned()).collect());
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm));
    let tickets = Arc::new(achilles_realtime::ticket::TicketStore::new(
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
        blobs.clone(),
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
    let media: Arc<dyn MediaPlane> = Arc::new(NoopMediaPlane::new(None));
    let meetings = MeetingsState::new(
        auth.clone(),
        pool.clone(),
        Arc::clone(&perm),
        Some(Arc::clone(&media)),
        "ws://127.0.0.1:7880",
    );
    let calls = CallsState::new(
        auth,
        Arc::new(achilles_meetings::calls::CallService::new(
            pool.clone(),
            perm,
            Some(Arc::clone(&media)),
            Arc::new(Notify::new()),
            Arc::new(achilles_message::CardRegistry::with_builtins()),
        )),
        Some(media),
    );
    let webhook = LiveKitWebhookState::new(pool, webhook_verifier).with_recording_wakes(wakes);
    build_app_with_meetings(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        blobs,
        ws,
        chat,
        notifications,
        meetings,
        calls,
        webhook,
        achilles_core::config::AppEnv::Test,
        None,
    )
}

async fn insert_processing_recording(pool: &PgPool, new: &NewRecording, size_bytes: i64) {
    let mut tx = pool.begin().await.unwrap();
    assert!(insert_starting(&mut tx, new).await.unwrap());
    assert!(to_recording(&mut tx, new.id).await.unwrap());
    assert!(
        to_processing(
            &mut tx,
            new.id,
            ProcessingInput {
                size_bytes,
                duration_seconds: Some(10),
                reason_if_unset: RecordingEndReason::HostStopped,
            },
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
}

fn sign_webhook_jwt(body: &[u8]) -> String {
    let header_b64 = Base64UrlUnpadded::encode_string(br#"{"alg":"HS256","typ":"JWT"}"#);
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let sha_b64 = Base64::encode_string(Sha256::digest(body).as_slice());
    let claims = json!({
        "iss": LIVEKIT_API_KEY,
        "exp": now_secs + 60,
        "sha256": sha_b64,
    });
    let claims_b64 =
        Base64UrlUnpadded::encode_string(serde_json::to_vec(&claims).unwrap().as_slice());
    let signing_input = format!("{header_b64}.{claims_b64}");
    let mut mac = Hmac::<Sha256>::new_from_slice(LIVEKIT_API_SECRET.as_bytes()).unwrap();
    mac.update(signing_input.as_bytes());
    let sig_b64 = Base64UrlUnpadded::encode_string(&mac.finalize().into_bytes());
    format!("{signing_input}.{sig_b64}")
}

#[tokio::test]
async fn egress_gc_keeps_all_recording_states_and_removes_untracked_files() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (org_id, host_id, meeting_id, room_name, session_number, _) =
        setup_org_host_and_meeting(&db.pool, &auth_svc).await;

    let store = Arc::new(FakeObjectStore::default());
    let old_ms: i64 = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM (now() - interval '1 hour')) * 1000)::bigint",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();

    // Non-active rows (`processing`, `ready` with blob, recent and old `failed`) plus an untracked object.
    let processing_id = Uuid::now_v7();
    let ready_id = Uuid::now_v7();
    let failed_id = Uuid::now_v7();
    let failed_old_id = Uuid::now_v7();
    let active_id = Uuid::now_v7();
    let untracked_key = recording_key(org_id, Uuid::now_v7());

    let k_processing = recording_key(org_id, processing_id);
    let k_ready = recording_key(org_id, ready_id);
    let k_failed = recording_key(org_id, failed_id);
    let k_failed_old = recording_key(org_id, failed_old_id);
    let k_active = recording_key(org_id, active_id);

    let mp4 = mp4_sample();
    let blob_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, uploaded_at, created_at, expires_at) \
         VALUES ($1, $2, $3, $4, 'video/mp4', 'rec.mp4', NULL, 'ready', $5, 'video/mp4', \
                 now() - interval '1 hour', now() - interval '1 hour', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(Sha256::digest(&mp4).as_slice())
    .bind(i64::try_from(mp4.len()).unwrap())
    .bind(&k_ready)
    .execute(&db.pool)
    .await
    .unwrap();

    {
        let mut tx = db.pool.begin().await.unwrap();
        for id in [processing_id, ready_id, failed_id, failed_old_id] {
            assert!(
                insert_starting(
                    &mut tx,
                    &NewRecording {
                        id,
                        org_id,
                        meeting_id,
                        session_number,
                        livekit_room_name: room_name.clone(),
                        started_by: Some(host_id),
                    },
                )
                .await
                .unwrap()
            );
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_processing(
                    &mut tx,
                    id,
                    ProcessingInput {
                        size_bytes: i64::try_from(mp4.len()).unwrap(),
                        duration_seconds: Some(10),
                        reason_if_unset: RecordingEndReason::HostStopped,
                    },
                )
                .await
                .unwrap()
            );
        }
        assert!(
            to_ready(
                &mut tx,
                ready_id,
                blob_id,
                i64::try_from(mp4.len()).unwrap(),
                0
            )
            .await
            .unwrap()
        );
        assert!(
            to_failed(
                &mut tx,
                failed_id,
                RecordingEndReason::ProcessingFailed,
                achilles_meetings::recordings_for_test::ReasonRule::Override,
            )
            .await
            .unwrap()
        );
        assert!(
            to_failed(
                &mut tx,
                failed_old_id,
                RecordingEndReason::ProcessingFailed,
                achilles_meetings::recordings_for_test::ReasonRule::Override,
            )
            .await
            .unwrap()
        );
        // Active row starts in `starting`.
        assert!(
            insert_starting(
                &mut tx,
                &NewRecording {
                    id: active_id,
                    org_id,
                    meeting_id,
                    session_number,
                    livekit_room_name: room_name.clone(),
                    started_by: Some(host_id),
                },
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
    }
    sqlx::query(
        "UPDATE meeting_recordings SET updated_at = now() - interval '25 hours' WHERE id = $1",
    )
    .bind(failed_old_id)
    .execute(&db.pool)
    .await
    .unwrap();

    for key in [
        &k_processing,
        &k_ready,
        &k_failed,
        &k_failed_old,
        &k_active,
        &untracked_key,
    ] {
        store.put_bytes(key, &mp4, old_ms);
    }

    let gc_deps = EgressGcDeps {
        pool: db.pool.clone(),
        store: Arc::clone(&store) as Arc<dyn ObjectStore>,
        active_keys: Arc::new(PgActiveEgressKeys::new()),
    };
    let gc_cfg = EgressGcConfig {
        min_age: Duration::from_millis(10),
        ..EgressGcConfig::DEFAULT
    };

    // Pass 1: active row is `starting`.
    let report1 = run_egress_gc_once_with_config(&gc_deps, gc_cfg)
        .await
        .unwrap();
    assert_eq!(report1.blobs_deleted, 0);
    assert_eq!(report1.blobs_kept_referenced, 1);
    assert_eq!(report1.objects_deleted, 2);
    assert!(!store.contains(&untracked_key));
    assert!(!store.contains(&k_failed_old));
    for kept in [&k_active, &k_processing, &k_ready, &k_failed] {
        assert!(store.contains(kept), "expected GC to keep {kept}");
    }
    let ready_blob_exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM blobs WHERE id = $1)")
            .bind(blob_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert!(ready_blob_exists);

    // Pass 2: transition active row to `recording` and check GC keeps its file.
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(to_recording(&mut tx, active_id).await.unwrap());
        tx.commit().await.unwrap();
    }
    let report2 = run_egress_gc_once_with_config(&gc_deps, gc_cfg)
        .await
        .unwrap();
    assert_eq!(report2.objects_deleted, 0);
    assert!(store.contains(&k_active));

    // Pass 3: transition active row to `stopping` and check GC keeps its file.
    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            to_stopping(&mut tx, active_id, RecordingEndReason::HostStopped)
                .await
                .unwrap()
        );
        tx.commit().await.unwrap();
    }
    let report3 = run_egress_gc_once_with_config(&gc_deps, gc_cfg)
        .await
        .unwrap();
    assert_eq!(report3.objects_deleted, 0);
    assert!(store.contains(&k_active));

    db.finish().await;
}

#[tokio::test]
async fn hash_worker_adapter_creates_unshared_blob_and_general_download_refuses_host() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (org_id, host_id, meeting_id, room_name, session_number, host_cookie) =
        setup_org_host_and_meeting(&db.pool, &auth_svc).await;

    let store = Arc::new(FakeObjectStore::default());
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let blobs = Arc::new(BlobService::new(
        db.pool.clone(),
        perm,
        Arc::clone(&store) as Arc<dyn ObjectStore>,
        test_s3_config(),
    ));

    let rec_id = Uuid::now_v7();
    let key = recording_key(org_id, rec_id);
    let mp4 = mp4_sample();
    store.put_bytes(&key, &mp4, 0);

    insert_processing_recording(
        &db.pool,
        &NewRecording {
            id: rec_id,
            org_id,
            meeting_id,
            session_number,
            livekit_room_name: room_name,
            started_by: Some(host_id),
        },
        i64::try_from(mp4.len()).unwrap(),
    )
    .await;

    let deps = RecordingHashDeps {
        pool: db.pool.clone(),
        store: Arc::new(BlobServiceRecordingStore::new(Arc::clone(&blobs))),
        wake: Arc::new(Notify::new()),
        outbox_wake: None,
    };
    let outcome = hash_once(&deps).await.unwrap();
    assert_eq!(outcome, HashOutcome::Ready);

    let (status, blob_id, size_bytes): (String, Option<Uuid>, Option<i64>) =
        sqlx::query_as("SELECT status, blob_id, size_bytes FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(status, "ready");
    let blob_id = blob_id.expect("blob_id must be set");
    assert_eq!(size_bytes, Some(i64::try_from(mp4.len()).unwrap()));

    let (blob_status, blob_key): (String, Option<String>) =
        sqlx::query_as("SELECT status, storage_key FROM blobs WHERE id = $1")
            .bind(blob_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(blob_status, "ready");
    assert_eq!(blob_key.as_deref(), Some(key.as_str()));

    let tuple_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1",
    )
    .bind(blob_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tuple_count, 0);

    // General blob download must refuse the host because the recording blob has no permission tuples.
    let app = build_router_for_test(
        db.pool.clone(),
        auth_svc,
        Some(blobs),
        None,
        RecordingWakes::default(),
    );
    let res = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/v1/blobs/{blob_id}/download"))
                .header(header::COOKIE, &host_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let json: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(json["error"]["code"], "permission_denied");

    db.finish().await;
}

#[tokio::test]
async fn hash_worker_adapter_fails_missing_or_non_mp4_and_retries_unavailable_or_conflict() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (org_id, host_id, meeting_id, room_name, session_number, _) =
        setup_org_host_and_meeting(&db.pool, &auth_svc).await;

    let store = Arc::new(FakeObjectStore::default());
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let blobs = Arc::new(BlobService::new(
        db.pool.clone(),
        perm,
        Arc::clone(&store) as Arc<dyn ObjectStore>,
        test_s3_config(),
    ));
    let deps = RecordingHashDeps {
        pool: db.pool.clone(),
        store: Arc::new(BlobServiceRecordingStore::new(blobs)),
        wake: Arc::new(Notify::new()),
        outbox_wake: None,
    };

    // 1. Missing object -> failed immediately.
    let missing_id = Uuid::now_v7();
    insert_processing_recording(
        &db.pool,
        &NewRecording {
            id: missing_id,
            org_id,
            meeting_id,
            session_number,
            livekit_room_name: room_name.clone(),
            started_by: Some(host_id),
        },
        128,
    )
    .await;
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Failed);
    let (st, reason): (String, Option<String>) =
        sqlx::query_as("SELECT status, end_reason FROM meeting_recordings WHERE id = $1")
            .bind(missing_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(st, "failed");
    assert_eq!(reason.as_deref(), Some("processing_failed"));

    // 2. Non-MP4 object -> failed immediately.
    let bad_mp4_id = Uuid::now_v7();
    insert_processing_recording(
        &db.pool,
        &NewRecording {
            id: bad_mp4_id,
            org_id,
            meeting_id,
            session_number,
            livekit_room_name: room_name.clone(),
            started_by: Some(host_id),
        },
        128,
    )
    .await;
    store.put_bytes(&recording_key(org_id, bad_mp4_id), b"not-an-mp4-header", 0);
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Failed);
    let st: String = sqlx::query_scalar("SELECT status FROM meeting_recordings WHERE id = $1")
        .bind(bad_mp4_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(st, "failed");

    // 3. Unavailable store on verify -> retried, then succeeds.
    let retry_id = Uuid::now_v7();
    let retry_key = recording_key(org_id, retry_id);
    insert_processing_recording(
        &db.pool,
        &NewRecording {
            id: retry_id,
            org_id,
            meeting_id,
            session_number,
            livekit_room_name: room_name,
            started_by: Some(host_id),
        },
        128,
    )
    .await;
    store.put_bytes(&retry_key, &mp4_sample(), 0);
    store.push_read_failure(StoreError::Upstream("s3 503".to_owned()));
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Retried);
    let (st, attempts): (String, i32) =
        sqlx::query_as("SELECT status, processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(retry_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(st, "processing");
    assert_eq!(attempts, 1);

    // 4. Conflict during insert_blob (head size changed after verify) -> retried, then succeeds.
    store.set_head_override(&retry_key, 9999);
    sqlx::query("UPDATE meeting_recordings SET processing_next_at = now() - interval '1 second' WHERE id = $1")
        .bind(retry_id)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Retried);
    let (st, attempts): (String, i32) =
        sqlx::query_as("SELECT status, processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(retry_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(st, "processing");
    assert_eq!(attempts, 2);

    store.clear_head_override(&retry_key);
    sqlx::query("UPDATE meeting_recordings SET processing_next_at = now() - interval '1 second' WHERE id = $1")
        .bind(retry_id)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);

    db.finish().await;
}

#[tokio::test]
async fn signed_egress_ended_webhook_wakes_hash_worker_immediately() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (org_id, host_id, meeting_id, room_name, session_number, _) =
        setup_org_host_and_meeting(&db.pool, &auth_svc).await;

    let store = Arc::new(FakeObjectStore::default());
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let blobs = Arc::new(BlobService::new(
        db.pool.clone(),
        perm,
        Arc::clone(&store) as Arc<dyn ObjectStore>,
        test_s3_config(),
    ));

    let rec_id = Uuid::now_v7();
    let key = recording_key(org_id, rec_id);
    let mp4 = mp4_sample();
    store.put_bytes(&key, &mp4, 0);

    {
        let mut tx = db.pool.begin().await.unwrap();
        assert!(
            insert_starting(
                &mut tx,
                &NewRecording {
                    id: rec_id,
                    org_id,
                    meeting_id,
                    session_number,
                    livekit_room_name: room_name.clone(),
                    started_by: Some(host_id),
                },
            )
            .await
            .unwrap()
        );
        assert!(to_recording(&mut tx, rec_id).await.unwrap());
        tx.commit().await.unwrap();
    }
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_wire_wake_1' WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let outbox_wake = Arc::new(Notify::new());
    let wakes = RecordingWakes::new(Some(Arc::clone(&outbox_wake)));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // Spawn the real worker with its 30 s default poll so only the webhook wake can make it fast.
    let worker_handle = tokio::spawn(run_recording_hash_worker(
        RecordingHashDeps {
            pool: db.pool.clone(),
            store: Arc::new(BlobServiceRecordingStore::new(Arc::clone(&blobs))),
            wake: Arc::clone(&wakes.hash),
            outbox_wake: wakes.outbox.clone(),
        },
        shutdown_rx,
    ));
    tokio::time::sleep(Duration::from_millis(100)).await;

    let verifier = WebhookVerifier::new(LiveKitKeys {
        api_key: LIVEKIT_API_KEY.to_owned(),
        api_secret: LIVEKIT_API_SECRET.to_owned(),
    });
    let app = build_router_for_test(
        db.pool.clone(),
        auth_svc,
        Some(blobs),
        Some(verifier),
        wakes,
    );

    let payload = json!({
        "id": "evt_wire_ended_1",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_wire_wake_1",
            "roomName": room_name,
            "status": 3,
            "fileResults": [{
                "filename": key,
                "location": format!("s3://achilles-test/{key}"),
                "size": i64::try_from(mp4.len()).unwrap(),
                "duration": 5_000_000_000_i64,
            }],
        }
    });
    let body = serde_json::to_vec(&payload).unwrap();
    let jwt = sign_webhook_jwt(&body);

    let posted_at = Instant::now();
    let res = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/internal/webhooks/livekit")
                .header(header::CONTENT_TYPE, "application/webhook+json")
                .header(header::AUTHORIZATION, format!("Bearer {jwt}"))
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let status: String =
            sqlx::query_scalar("SELECT status FROM meeting_recordings WHERE id = $1")
                .bind(rec_id)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        if status == "ready" {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "recording stayed {status} past 5 s (hash worker wake missed)"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        posted_at.elapsed() < Duration::from_secs(5),
        "expected immediate wake well before 30 s poll"
    );

    let _ = shutdown_tx.send(true);
    tokio::time::timeout(Duration::from_secs(5), worker_handle)
        .await
        .expect("hash worker stops on shutdown")
        .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn shutdown_during_long_verify_ends_promptly_and_returns_attempt() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (org_id, host_id, meeting_id, room_name, session_number, _) =
        setup_org_host_and_meeting(&db.pool, &auth_svc).await;

    let store = Arc::new(FakeObjectStore::default());
    let (entered, _release) = store.arm_read_pause();
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let blobs = Arc::new(BlobService::new(
        db.pool.clone(),
        perm,
        Arc::clone(&store) as Arc<dyn ObjectStore>,
        test_s3_config(),
    ));

    let rec_id = Uuid::now_v7();
    let key = recording_key(org_id, rec_id);
    store.put_bytes(&key, &mp4_sample(), 0);
    insert_processing_recording(
        &db.pool,
        &NewRecording {
            id: rec_id,
            org_id,
            meeting_id,
            session_number,
            livekit_room_name: room_name,
            started_by: Some(host_id),
        },
        128,
    )
    .await;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_recording_hash_worker(
        RecordingHashDeps {
            pool: db.pool.clone(),
            store: Arc::new(BlobServiceRecordingStore::new(blobs)),
            wake: Arc::new(Notify::new()),
            outbox_wake: None,
        },
        shutdown_rx,
    ));

    entered.notified().await;
    let _ = shutdown_tx.send(true);
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("shutdown during long verify must finish well within shutdown_timeout")
        .unwrap();

    let (status, attempts): (String, i32) =
        sqlx::query_as("SELECT status, processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(status, "processing");
    assert_eq!(attempts, 0);

    db.finish().await;
}

/// In-process S3 stub with no objects. It answers a list request with an empty listing and any
/// object request with `NoSuchKey`. It returns the request line of every request it served.
async fn spawn_empty_s3_server() -> (u16, watch::Sender<bool>, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&requests);
    let (stop_tx, mut stop_rx) = watch::channel(false);
    tokio::spawn(async move {
        let listing = http_reply(
            "200 OK",
            r#"<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>achilles-test</Name><Prefix>egress/</Prefix><IsTruncated>false</IsTruncated></ListBucketResult>"#,
        );
        let missing = http_reply(
            "404 Not Found",
            r#"<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>"#,
        );
        loop {
            tokio::select! {
                () = async {
                    while !*stop_rx.borrow() {
                        if stop_rx.changed().await.is_err() {
                            break;
                        }
                    }
                } => break,
                accepted = listener.accept() => {
                    let Ok((mut sock, _)) = accepted else { break; };
                    let (listing, missing, log) =
                        (listing.clone(), missing.clone(), Arc::clone(&log));
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let read = sock.read(&mut buf).await.unwrap_or(0);
                        let line = String::from_utf8_lossy(&buf[..read])
                            .lines()
                            .next()
                            .unwrap_or_default()
                            .to_owned();
                        let reply = if line.contains("list-type=2") { &listing } else { &missing };
                        log.lock().unwrap().push(line);
                        let _ = sock.write_all(reply.as_bytes()).await;
                        let _ = sock.shutdown().await;
                    });
                }
            }
        }
    });
    (port, stop_tx, requests)
}

fn http_reply(status: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn free_port() -> u16 {
    StdTcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

struct HttpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

fn send_http_request(port: u16, raw_request: &str) -> Option<HttpResponse> {
    let mut stream = StdTcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    stream.write_all(raw_request.as_bytes()).ok()?;
    let mut raw = String::new();
    stream.read_to_string(&mut raw).ok()?;
    let (head, body) = raw.split_once("\r\n\r\n")?;
    let mut lines = head.lines();
    let status_line = lines.next()?;
    let status = status_line.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    Some(HttpResponse {
        status,
        headers,
        body: body.to_owned(),
    })
}

fn wait_until_ready(child: &mut Child, port: u16) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if let Some(resp) = send_http_request(
            port,
            "GET /ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        ) && resp.status == 200
        {
            return;
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("server exited early with {status}");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    panic!("server did not answer /ready within 20 s");
}

struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn child_mut(&mut self) -> &mut Child {
        self.0.as_mut().unwrap()
    }

    fn take(&mut self) -> Child {
        self.0.take().unwrap()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Starts the real server binary on `port` against `db_url` and the S3 stub on `s3_port`.
fn spawn_server(db_url: &str, port: u16, s3_port: u16, egress_enabled: bool) -> Child {
    Command::new(BIN)
        .env_clear()
        .env("DATABASE_URL", db_url)
        .env("ACHILLES_HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("ACHILLES_ENV", "test")
        .env("ACHILLES_WEB_ORIGIN", WEB_ORIGIN)
        .env("ACHILLES_COOKIE_SECURE", "false")
        .env("ACHILLES_SHUTDOWN_TIMEOUT_MS", "5000")
        .env("ACHILLES_MEDIA_PLANE", "noop")
        .env("ACHILLES_LIVEKIT_API_KEY", LIVEKIT_API_KEY)
        .env("ACHILLES_LIVEKIT_API_SECRET", LIVEKIT_API_SECRET)
        .env(
            "ACHILLES_S3_ENDPOINT",
            format!("http://127.0.0.1:{s3_port}"),
        )
        .env("ACHILLES_S3_BUCKET", "achilles-test")
        .env("ACHILLES_S3_ACCESS_KEY_ID", "test-key")
        .env("ACHILLES_S3_SECRET_ACCESS_KEY", "test-secret")
        .env(
            "ACHILLES_LIVEKIT_EGRESS_ENABLED",
            if egress_enabled { "true" } else { "false" },
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

/// Sends SIGTERM to the server and waits up to `timeout` for it to exit.
fn sigterm_and_wait(child: &mut Child, timeout: Duration) -> std::process::ExitStatus {
    let killed = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .status()
        .unwrap();
    assert!(killed.success());
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("server did not exit within {timeout:?} of SIGTERM");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn assert_binary_capability_and_sigterm(
    db_url: &str,
    s3_port: u16,
    egress_enabled: bool,
    email: &str,
    password: &str,
) {
    let port = free_port();
    let child = spawn_server(db_url, port, s3_port, egress_enabled);
    let mut guard = ChildGuard(Some(child));

    wait_until_ready(guard.child_mut(), port);

    let login_body = serde_json::to_string(&json!({
        "email": email,
        "password": password,
    }))
    .unwrap();
    let login_req = format!(
        "POST /v1/auth/login HTTP/1.1\r\nHost: localhost\r\nOrigin: {WEB_ORIGIN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        login_body.len(),
        login_body
    );
    let login_resp = send_http_request(port, &login_req).expect("login response");
    assert_eq!(login_resp.status, 200);
    let cookie = login_resp
        .headers
        .iter()
        .find(|(k, _)| k == "set-cookie")
        .map(|(_, v)| v.split(';').next().unwrap().to_owned())
        .expect("set-cookie header");

    let me_req = format!(
        "GET /v1/auth/me HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\nConnection: close\r\n\r\n"
    );
    let me_resp = send_http_request(port, &me_req).expect("/v1/auth/me response");
    assert_eq!(me_resp.status, 200);
    let me_json: Value = serde_json::from_str(&me_resp.body).unwrap();
    let caps: Vec<&str> = me_json["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(caps.contains(&"meetings"));
    assert_eq!(
        caps.contains(&"meetings.recording"),
        egress_enabled,
        "egress_enabled={egress_enabled}, caps={caps:?}"
    );

    let mut child = guard.take();
    let exit_status = sigterm_and_wait(&mut child, Duration::from_secs(5));
    assert_eq!(exit_status.code(), Some(0));
}

#[tokio::test]
async fn binary_exposes_recording_capability_only_when_flag_enabled_and_stops_on_sigterm() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (_org_id, _host_id, _meeting_id, _room_name, _session_number, _) =
        setup_org_host_and_meeting(&db.pool, &auth_svc).await;

    let (s3_port, s3_stop, _s3_requests) = spawn_empty_s3_server().await;
    let db_url = db.url();

    tokio::task::spawn_blocking(move || {
        assert_binary_capability_and_sigterm(
            &db_url,
            s3_port,
            true,
            "host@acme.test",
            "strong-password-1234",
        );
        assert_binary_capability_and_sigterm(
            &db_url,
            s3_port,
            false,
            "host@acme.test",
            "strong-password-1234",
        );
    })
    .await
    .unwrap();

    let _ = s3_stop.send(true);
    db.finish().await;
}

/// The org, host and meeting session that the recordings of the binary test belong to.
struct RecordingSeat {
    org_id: Uuid,
    host_id: Uuid,
    meeting_id: Uuid,
    room_name: String,
    session_number: i32,
}

/// The bound for each worker to act. The comparing task acts on its first pass, and the hash
/// worker acts on the webhook wake, since its own poll is 30 s.
const RECORDING_WORKER_DEADLINE: Duration = Duration::from_secs(10);

/// Starts the real binary with the egress flag on, then off, on one database. In each run the
/// comparing task fails a `starting` row only it can end, the cleanup loop lists `egress/` in S3,
/// and the hash worker fails a `processing` row that only the signed webhook's wake reaches in time.
#[tokio::test]
async fn binary_runs_recording_workers_with_flag_on_and_off() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (org_id, host_id, meeting_id, room_name, session_number, _) =
        setup_org_host_and_meeting(&db.pool, &auth_svc).await;
    let seat = RecordingSeat {
        org_id,
        host_id,
        meeting_id,
        room_name,
        session_number,
    };
    let db_url = db.url();
    for egress_enabled in [true, false] {
        run_recording_workers_once(&db.pool, &db_url, &seat, egress_enabled).await;
    }
    db.finish().await;
}

async fn run_recording_workers_once(
    pool: &PgPool,
    db_url: &str,
    seat: &RecordingSeat,
    egress_enabled: bool,
) {
    let (s3_port, s3_stop, s3_requests) = spawn_empty_s3_server().await;

    // A `starting` row with no egress id and no job, started over 60 s ago. Rule 4 of the comparing
    // task fails it on that task's first pass, and nothing else touches a starting row.
    let stale = insert_recording_row(pool, seat, false).await;
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '2 minutes' WHERE id = $1",
    )
    .bind(stale)
    .execute(pool)
    .await
    .unwrap();

    let port = free_port();
    let guard = ChildGuard(Some(spawn_server(db_url, port, s3_port, egress_enabled)));
    let mut guard = tokio::task::spawn_blocking(move || {
        let mut guard = guard;
        wait_until_ready(guard.child_mut(), port);
        guard
    })
    .await
    .unwrap();

    // The cleanup loop is spawned after the hash worker, and the hash worker's first pass only
    // reads the database, so this listing is seen after that pass.
    wait_for_s3_request(&s3_requests, "prefix=egress").await;
    wait_for_status(pool, stale, "failed").await;
    let (end_reason, attempts): (Option<String>, i32) = sqlx::query_as(
        "SELECT end_reason, processing_attempts FROM meeting_recordings WHERE id = $1",
    )
    .bind(stale)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(end_reason.as_deref(), Some("start_timeout"));
    assert_eq!(
        attempts, 0,
        "the hash worker never claimed the starting row"
    );

    // A `recording` row the webhook can match by egress id. The webhook moves it to `processing`,
    // and only the hash worker can fail it from there, because its object is missing from S3.
    let hashed = insert_recording_row(pool, seat, true).await;
    let egress_id = format!("EG_{}", Uuid::now_v7().simple());
    sqlx::query("UPDATE meeting_recordings SET egress_id = $2 WHERE id = $1")
        .bind(hashed)
        .bind(&egress_id)
        .execute(pool)
        .await
        .unwrap();
    let key = recording_key(seat.org_id, hashed);
    let body = serde_json::to_vec(&json!({
        "id": format!("evt_{}", Uuid::now_v7().simple()),
        "event": "egress_ended",
        "egressInfo": {
            "egressId": egress_id,
            "roomName": seat.room_name,
            "status": 3,
            "fileResults": [{
                "filename": key,
                "location": format!("s3://achilles-test/{key}"),
                "size": i64::try_from(mp4_sample().len()).unwrap(),
                "duration": 5_000_000_000_i64,
            }],
        }
    }))
    .unwrap();
    let jwt = sign_webhook_jwt(&body);
    let body_len = body.len();
    let request = format!(
        "POST /internal/webhooks/livekit HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {jwt}\r\nContent-Type: application/webhook+json\r\nContent-Length: {body_len}\r\nConnection: close\r\n\r\n{}",
        String::from_utf8(body).unwrap()
    );
    let res = http_exchange(port, request).await;
    assert_eq!(res.status, 204, "webhook answer: {}", res.body);
    wait_for_status(pool, hashed, "failed").await;
    let attempts: i32 =
        sqlx::query_scalar("SELECT processing_attempts FROM meeting_recordings WHERE id = $1")
            .bind(hashed)
            .fetch_one(pool)
            .await
            .unwrap();
    assert!(attempts >= 1, "the hash worker claimed the processing row");
    wait_for_s3_request(&s3_requests, &key).await;

    let mut child = guard.take();
    let exit_status =
        tokio::task::spawn_blocking(move || sigterm_and_wait(&mut child, Duration::from_secs(5)))
            .await
            .unwrap();
    assert_eq!(exit_status.code(), Some(0));
    let _ = s3_stop.send(true);
}

async fn insert_recording_row(pool: &PgPool, seat: &RecordingSeat, recording: bool) -> Uuid {
    let id = Uuid::now_v7();
    let new = NewRecording {
        id,
        org_id: seat.org_id,
        meeting_id: seat.meeting_id,
        session_number: seat.session_number,
        livekit_room_name: seat.room_name.clone(),
        started_by: Some(seat.host_id),
    };
    let mut tx = pool.begin().await.unwrap();
    assert!(insert_starting(&mut tx, &new).await.unwrap());
    if recording {
        assert!(to_recording(&mut tx, id).await.unwrap());
    }
    tx.commit().await.unwrap();
    id
}

/// Polls the recording's status until it is `want`, and fails once the worker deadline passes.
async fn wait_for_status(pool: &PgPool, id: Uuid, want: &str) {
    let deadline = Instant::now() + RECORDING_WORKER_DEADLINE;
    loop {
        let status: String =
            sqlx::query_scalar("SELECT status FROM meeting_recordings WHERE id = $1")
                .bind(id)
                .fetch_one(pool)
                .await
                .unwrap();
        if status == want {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "recording {id} is still {status} after {RECORDING_WORKER_DEADLINE:?}, wanted {want}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Polls the S3 stub's request log until a request line contains `needle`.
async fn wait_for_s3_request(requests: &Mutex<Vec<String>>, needle: &str) {
    let deadline = Instant::now() + RECORDING_WORKER_DEADLINE;
    loop {
        if requests
            .lock()
            .unwrap()
            .iter()
            .any(|line| line.contains(needle))
        {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "the S3 stub saw no request containing {needle:?} within {RECORDING_WORKER_DEADLINE:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Runs one blocking HTTP exchange with the server off the async runtime.
async fn http_exchange(port: u16, raw: String) -> HttpResponse {
    tokio::task::spawn_blocking(move || send_http_request(port, &raw))
        .await
        .unwrap()
        .expect("the server answers the request")
}
