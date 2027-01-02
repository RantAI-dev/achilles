#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL HTTP acceptance tests for `/v1/meetings/{id}/recordings*` and `activeRecording`.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::process::{Command, Stdio};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_blobs::{BlobService, ObjectStore, StoreError, VerifiedObject};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{RecordingConfig, S3Config, WebConfig};
use achilles_meetings::calls::{CallMediaKind, CallService, StartCallInput, register_call_card};
use achilles_meetings::livekit::{NoopEgressPlane, NoopMediaPlane};
use achilles_meetings::recordings_for_test::{NewRecording, insert_starting_rust, to_composing};
use achilles_meetings::{Caller, EgressPlane, MediaPlane, RecordingEndReason, RecordingWakes};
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
use achilles_server::meetings::RecordingSetup;
use achilles_server::{
    AppState, AuthState, CAPABILITIES, CallsState, ChatState, LiveKitWebhookState, MeetingsState,
    NotificationsState, OrgState, ProbeError, ReadinessProbe, WsState, build_app_with_meetings,
};
use axum::Router;
use axum::body::Body;
use axum::http::{HeaderValue, Request, StatusCode, header};
use bytes::Bytes;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use db_guard::{DbGuard, finish_all};

#[path = "meetings_recordings_pg/consent.rs"]
mod consent;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const WEB_ORIGIN: &str = "http://web.allowed.test";

struct TestDb {
    pool: PgPool,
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
        admin.close().await;
        let db_url = PgConnectOptions::from_str(&url)
            .unwrap()
            .database(&name)
            .to_url_lossy()
            .to_string();
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect(&db_url)
            .await
            .expect("connect to test db");
        let migrate = Command::new(BIN)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", "/tmp")
            .env("DATABASE_URL", &db_url)
            .env("ACHILLES_WEB_ORIGIN", WEB_ORIGIN)
            .env("ACHILLES_ENV", "development")
            .args(["migrate"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("spawn migrate");
        assert_eq!(
            migrate.status.code(),
            Some(0),
            "migrate failed: {}",
            String::from_utf8_lossy(&migrate.stderr)
        );
        Self { pool, guard }
    }

    async fn finish(self) {
        self.pool.close().await;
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

struct StubStore;
fn store_refused<T>() -> achilles_blobs::BoxFuture<'static, Result<T, StoreError>> {
    Box::pin(async { Err(StoreError::Upstream("stub store".to_owned())) })
}
impl ObjectStore for StubStore {
    fn head<'a>(
        &'a self,
        _key: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<Option<u64>, StoreError>> {
        store_refused()
    }
    fn copy<'a>(
        &'a self,
        _from: &'a str,
        _to: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<(), StoreError>> {
        store_refused()
    }
    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> achilles_blobs::BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        store_refused()
    }
    fn delete<'a>(
        &'a self,
        _key: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<(), StoreError>> {
        store_refused()
    }
    fn put<'a>(
        &'a self,
        _key: &'a str,
        _bytes: Bytes,
        _content_type: &'a str,
    ) -> achilles_blobs::BoxFuture<'a, Result<(), StoreError>> {
        store_refused()
    }
}

fn make_blobs(pool: &PgPool, perm: Arc<dyn achilles_perm::PermissionService>) -> Arc<BlobService> {
    Arc::new(BlobService::new(
        pool.clone(),
        perm,
        Arc::new(StubStore),
        S3Config {
            endpoint: "https://s3.example.test".to_owned(),
            public_endpoint: "https://s3.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "test-key".to_owned(),
            secret_access_key: "test-secret".to_owned(),
            timeout: Duration::from_secs(5),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        },
    ))
}

fn build_app(
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    with_media: bool,
    with_blobs: bool,
    egress_enabled: bool,
    org_quota_bytes: u64,
) -> Router {
    let mut caps: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
    if with_media {
        caps.push("meetings".to_owned());
    }
    if with_media && with_blobs && egress_enabled {
        caps.push("meetings.recording".to_owned());
    }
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
    .with_capabilities(caps);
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
    let media: Option<Arc<dyn MediaPlane>> = if with_media {
        Some(Arc::new(NoopMediaPlane::new(None)))
    } else {
        None
    };
    let blobs = if with_blobs {
        Some(make_blobs(&pool, Arc::clone(&perm)))
    } else {
        None
    };
    let recording = RecordingSetup {
        egress: if with_media {
            Some(Arc::new(NoopEgressPlane::new()) as Arc<dyn EgressPlane>)
        } else {
            None
        },
        config: RecordingConfig {
            egress_enabled,
            org_quota_bytes,
        },
        wakes: RecordingWakes::new(None),
        blobs,
    };
    let meetings = MeetingsState::new(
        auth.clone(),
        pool.clone(),
        Arc::clone(&perm),
        media.clone(),
        "ws://127.0.0.1:7880",
    )
    .with_recording(recording);
    let calls = CallsState::new(
        auth,
        Arc::new(CallService::new(
            pool.clone(),
            perm,
            media.clone(),
            Arc::new(Notify::new()),
            Arc::new(achilles_message::CardRegistry::with_builtins()),
        )),
        media,
    );
    let webhook = LiveKitWebhookState::new(pool, None);
    build_app_with_meetings(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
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

async fn req(
    app: &Router,
    method: &str,
    path: &str,
    cookie: Option<&str>,
    origin: Option<&str>,
    content_type: Option<&str>,
    body: Option<&str>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(c) = cookie {
        builder = builder.header(header::COOKIE, c);
    }
    if let Some(o) = origin {
        builder = builder.header(header::ORIGIN, o);
    }
    if let Some(ct) = content_type {
        builder = builder.header(header::CONTENT_TYPE, ct);
    }
    let body = body.map_or_else(Body::empty, |b| Body::from(b.to_owned()));
    let res = app
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, headers, json)
}

#[tokio::test]
async fn recording_routes_enforce_guard_orders_flags_dispositions_and_active_recording() {
    let db = TestDb::new().await;
    let auth_svc = Arc::new(AuthService::new(
        db.pool.clone(),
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

    let org_id = Uuid::now_v7();
    let host_id = Uuid::now_v7();
    let mut tx = db.pool.begin().await.unwrap();
    let host_created = create_org_with_owner(
        &mut tx,
        &auth_svc,
        OrgCreation::Bootstrap,
        org_id,
        "RecOrg",
        host_id,
        "host@rec.test",
        "Host",
    )
    .await
    .unwrap();
    let member_inv = auth_svc
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: "member@rec.test".to_owned(),
                display_name: "Member".to_owned(),
                role: OrgRole::Member,
                invited_by: None,
            },
        )
        .await
        .unwrap();
    let member_id = member_inv.user_id;
    let outsider_inv = auth_svc
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: "outsider@rec.test".to_owned(),
                display_name: "Outsider".to_owned(),
                role: OrgRole::Admin,
                invited_by: None,
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let accept = |link: String| {
        let svc = Arc::clone(&auth_svc);
        let c = client.clone();
        async move {
            let tok = link.rsplit_once("/invite/").unwrap().1.to_owned();
            let s = svc
                .accept_invite(&tok, "strong-password-1234", None, &c)
                .await
                .unwrap();
            format!("achilles_session={}", s.token)
        }
    };
    let host_cookie = accept(host_created.link).await;
    let member_cookie = accept(member_inv.link).await;
    let outsider_cookie = accept(outsider_inv.link).await;

    let app_on = build_app(
        db.pool.clone(),
        Arc::clone(&auth_svc),
        true,
        true,
        true,
        53_687_091_200,
    );
    let app_no_media = build_app(
        db.pool.clone(),
        Arc::clone(&auth_svc),
        false,
        true,
        true,
        53_687_091_200,
    );
    let app_no_blobs = build_app(
        db.pool.clone(),
        Arc::clone(&auth_svc),
        true,
        false,
        false,
        53_687_091_200,
    );
    let app_flag_off = build_app(
        db.pool.clone(),
        Arc::clone(&auth_svc),
        true,
        true,
        false,
        53_687_091_200,
    );
    let app_no_blobs_flag_on = build_app(
        db.pool.clone(),
        Arc::clone(&auth_svc),
        true,
        false,
        true,
        53_687_091_200,
    );

    // Create scheduled + instant + call meetings.
    let (s, _, m_json) = req(
        &app_on,
        "POST",
        "/v1/meetings",
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        Some("application/json"),
        Some(&json!({ "kind": "scheduled", "title": "Recorded Sync", "participantIds": [member_id.to_string()] }).to_string()),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let meeting_id = Uuid::parse_str(m_json["id"].as_str().unwrap()).unwrap();
    assert_eq!(m_json["activeRecording"], Value::Null);

    let (s, _, ended_json) = req(
        &app_on,
        "POST",
        "/v1/meetings",
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        Some("application/json"),
        Some(
            &json!({ "kind": "instant", "title": "Ended Instant", "participantIds": [] })
                .to_string(),
        ),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let ended_id = ended_json["id"].as_str().unwrap().to_owned();

    // Join ended_id then end it so it reaches `ended`.
    assert_eq!(
        req(
            &app_on,
            "POST",
            &format!("/v1/meetings/{ended_id}/join"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app_on,
            "POST",
            &format!("/v1/meetings/{ended_id}/end"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::OK
    );

    // Create a call meeting via CallService.
    let conv_id = Uuid::now_v7();
    let msg_id = Uuid::now_v7();
    let (u_a, u_b) = if host_id < member_id {
        (host_id, member_id)
    } else {
        (member_id, host_id)
    };
    let dm_key = format!("org:{org_id}:{u_a}:{u_b}");
    sqlx::query(
        "INSERT INTO conversations (id, org_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(conv_id)
    .bind(org_id)
    .bind(dm_key)
    .bind(host_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO chat_channel_counters (conversation_id) VALUES ($1)")
        .bind(conv_id)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO conversation_members (id, conversation_id, org_id, user_id) \
         VALUES ($1, $2, $3, $4), ($5, $2, $3, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(conv_id)
    .bind(org_id)
    .bind(host_id)
    .bind(Uuid::now_v7())
    .bind(member_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
         VALUES ($1, $2, 'conversation', $3, 'member', 'user', $4), \
                ($5, $2, 'conversation', $3, 'member', 'user', $6)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(conv_id)
    .bind(host_id)
    .bind(Uuid::now_v7())
    .bind(member_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let mut cards = achilles_message::CardRegistry::with_builtins();
    register_call_card(&mut cards).unwrap();
    let call_svc = CallService::new(
        db.pool.clone(),
        Arc::new(PgPermissionService::new(db.pool.clone())),
        Some(Arc::new(NoopMediaPlane::new(None))),
        Arc::new(Notify::new()),
        Arc::new(cards),
    );
    let call = call_svc
        .start_call(
            &Caller {
                org_id,
                user_id: host_id,
                role: OrgRole::Member,
                request_id: None,
            },
            StartCallInput {
                conversation_id: conv_id,
                media_kind: CallMediaKind::Audio,
                client_id: msg_id,
            },
        )
        .await
        .unwrap();
    let call_id = call.call.snapshot.meeting_id;

    let dummy_rec = Uuid::now_v7();
    let start_path = format!("/v1/meetings/{meeting_id}/recordings");
    let stop_path = format!("/v1/meetings/{meeting_id}/recordings/{dummy_rec}/stop");
    let dl_path = format!("/v1/meetings/{meeting_id}/recordings/{dummy_rec}/download");
    let del_path = format!("/v1/meetings/{meeting_id}/recordings/{dummy_rec}");

    // 1. 401 before everything on all 5 routes; 403 origin on mutations.
    for (method, path) in [
        ("POST", start_path.as_str()),
        ("POST", stop_path.as_str()),
        ("GET", start_path.as_str()),
        ("GET", dl_path.as_str()),
        ("DELETE", del_path.as_str()),
    ] {
        assert_eq!(
            req(&app_no_media, method, path, None, None, None, None)
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
    for (method, path) in [
        ("POST", start_path.as_str()),
        ("POST", stop_path.as_str()),
        ("DELETE", del_path.as_str()),
    ] {
        assert_eq!(
            req(
                &app_no_media,
                method,
                path,
                Some(&host_cookie),
                Some("http://evil.test"),
                None,
                None
            )
            .await
            .0,
            StatusCode::FORBIDDEN
        );
    }

    // 2. 503 with Retry-After: 60 before 400 on malformed id / bad body / bad disposition.
    for (app, method, path) in [
        (&app_no_media, "POST", "/v1/meetings/not-a-uuid/recordings"),
        (&app_no_blobs, "POST", "/v1/meetings/not-a-uuid/recordings"),
        (&app_flag_off, "POST", "/v1/meetings/not-a-uuid/recordings"),
        (
            &app_no_blobs_flag_on,
            "POST",
            "/v1/meetings/not-a-uuid/recordings",
        ),
        (
            &app_no_media,
            "POST",
            "/v1/meetings/not-a-uuid/recordings/not-a-uuid/stop",
        ),
        (
            &app_no_media,
            "GET",
            "/v1/meetings/not-a-uuid/recordings?limit=-1",
        ),
        (
            &app_no_media,
            "GET",
            "/v1/meetings/not-a-uuid/recordings/not-a-uuid/download?disposition=bad",
        ),
        (
            &app_no_blobs,
            "GET",
            "/v1/meetings/not-a-uuid/recordings/not-a-uuid/download?disposition=bad",
        ),
        (
            &app_no_blobs_flag_on,
            "GET",
            "/v1/meetings/not-a-uuid/recordings/not-a-uuid/download?disposition=bad",
        ),
        (
            &app_no_media,
            "DELETE",
            "/v1/meetings/not-a-uuid/recordings/not-a-uuid",
        ),
    ] {
        let (st, hdrs, body) = req(
            app,
            method,
            path,
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            Some("{bad"),
        )
        .await;
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{method} {path}");
        assert_eq!(
            hdrs.get(header::RETRY_AFTER),
            Some(&HeaderValue::from_static("60"))
        );
        assert_eq!(body["error"]["code"], "unavailable");
    }

    // 3. 400 validation errors on body, path UUIDs, limit/cursor, disposition.
    assert_eq!(
        req(
            &app_on,
            "POST",
            &start_path,
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            Some("application/json"),
            Some("{\"extra\":1}")
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        req(
            &app_on,
            "POST",
            &start_path,
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            Some("text/plain"),
            Some("{}")
        )
        .await
        .0,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    assert_eq!(
        req(
            &app_on,
            "POST",
            &start_path,
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            Some("application/json"),
            Some("{bad")
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        req(
            &app_on,
            "POST",
            &stop_path,
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            Some("application/json"),
            Some("{\"extra\":1}")
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let (st, _, dl_bad_disp) = req(
        &app_on,
        "GET",
        &format!("/v1/meetings/{meeting_id}/recordings/{dummy_rec}/download?disposition=bogus"),
        Some(&outsider_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(dl_bad_disp["error"]["code"], "invalid_request");
    assert_eq!(dl_bad_disp["error"]["errors"][0]["field"], "disposition");

    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{meeting_id}/recordings?limit=0"),
            Some(&outsider_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    // Non-object bodies and malformed cursors are 400; an over-max limit clamps like the meetings list.
    assert_eq!(
        req(
            &app_on,
            "POST",
            &start_path,
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            Some("application/json"),
            Some("[1]")
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{meeting_id}/recordings?cursor=bad!"),
            Some(&member_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{meeting_id}/recordings?limit=101"),
            Some(&member_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::OK
    );

    // 4. Start guards: 404 outsider -> 403 member -> 409 call -> 409 ended -> 409 not live (idle).
    // 3b. All-zero meeting id answers 404 not_found (never 500) across recordings and neighbouring
    // meeting routes, and writes nothing to meeting_recordings.
    let nil_id = Uuid::nil();
    let recordings_before: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recordings")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let consent_body = r#"{"connectionId":"conn-nil","decision":"stay","revision":1}"#;
    let invite_body = format!(r#"{{"userIds":["{dummy_rec}"]}}"#);
    for (method, path, content_type, body) in [
        (
            "POST",
            format!("/v1/meetings/{nil_id}/recordings"),
            None,
            None,
        ),
        (
            "GET",
            format!("/v1/meetings/{nil_id}/recordings"),
            None,
            None,
        ),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/recordings/{dummy_rec}/stop"),
            None,
            None,
        ),
        (
            "GET",
            format!("/v1/meetings/{nil_id}/recordings/{dummy_rec}/download"),
            None,
            None,
        ),
        (
            "DELETE",
            format!("/v1/meetings/{nil_id}/recordings/{dummy_rec}"),
            None,
            None,
        ),
        (
            "PUT",
            format!("/v1/meetings/{nil_id}/recordings/{dummy_rec}/consent"),
            Some("application/json"),
            Some(consent_body),
        ),
        ("GET", format!("/v1/meetings/{nil_id}"), None, None),
        (
            "PATCH",
            format!("/v1/meetings/{nil_id}"),
            Some("application/json"),
            Some(r#"{"isLocked":true}"#),
        ),
        ("POST", format!("/v1/meetings/{nil_id}/join"), None, None),
        ("POST", format!("/v1/meetings/{nil_id}/end"), None, None),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/mute-all"),
            None,
            None,
        ),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/participants"),
            Some("application/json"),
            Some(invite_body.as_str()),
        ),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/participants/{dummy_rec}/admit"),
            None,
            None,
        ),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/participants/{dummy_rec}/deny"),
            None,
            None,
        ),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/participants/{dummy_rec}/mute"),
            None,
            None,
        ),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/participants/{dummy_rec}/remove"),
            None,
            None,
        ),
        ("GET", format!("/v1/meetings/{nil_id}/messages"), None, None),
        (
            "POST",
            format!("/v1/meetings/{nil_id}/messages"),
            Some("application/json"),
            Some(r#"{"body":"hello"}"#),
        ),
    ] {
        let origin = (method != "GET").then_some(WEB_ORIGIN);
        let (st, _, resp) = req(
            &app_on,
            method,
            &path,
            Some(&host_cookie),
            origin,
            content_type,
            body,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{method} {path}: {resp}");
        assert_eq!(resp["error"]["code"], "not_found", "{method} {path}");
        assert!(
            resp["error"]["requestId"]
                .as_str()
                .is_some_and(|s| !s.is_empty()),
            "{method} {path} missing requestId"
        );
    }
    let recordings_after: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recordings")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(recordings_after, recordings_before);

    assert_eq!(
        req(
            &app_on,
            "POST",
            &start_path,
            Some(&outsider_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app_on,
            "POST",
            &start_path,
            Some(&member_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app_on,
            "POST",
            &format!("/v1/meetings/{call_id}/recordings"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let (_, _, ended_err) = req(
        &app_on,
        "POST",
        &format!("/v1/meetings/{ended_id}/recordings"),
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(ended_err["error"]["code"], "meeting_ended");
    let (_, _, idle_err) = req(
        &app_on,
        "POST",
        &start_path,
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(idle_err["error"]["code"], "meeting_not_live");
    assert_eq!(
        idle_err["error"]["message"],
        "This meeting is not running. Join it before you record."
    );

    // 5. Join both meetings so `meeting_id` becomes live; check `activeRecording` is null before start.
    let (_, _, j1) = req(
        &app_on,
        "POST",
        &format!("/v1/meetings/{meeting_id}/join"),
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        Some("application/json"),
        Some("{}"),
    )
    .await;
    assert_eq!(j1["activeRecording"], Value::Null);
    let (_, _, j_mem) = req(
        &app_on,
        "POST",
        &format!("/v1/meetings/{meeting_id}/join"),
        Some(&member_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(j_mem["activeRecording"], Value::Null);

    // Start succeeds with `{}` (201), second start -> 409 `recording_already_active`, another live meeting -> 503 `recording_busy` with Retry-After: 60.
    let (st, _, rec_started) = req(
        &app_on,
        "POST",
        &start_path,
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        Some("application/json"),
        Some("{}"),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let rec_id = Uuid::parse_str(rec_started["id"].as_str().unwrap()).unwrap();
    assert_eq!(rec_started["status"], "recording");

    // `activeRecording` populated in list, detail, and join responses while recording is active.
    let (_, _, d_live) = req(
        &app_on,
        "GET",
        &format!("/v1/meetings/{meeting_id}"),
        Some(&member_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(d_live["activeRecording"]["id"], rec_id.to_string());
    assert_eq!(d_live["activeRecording"]["status"], "recording");
    let (_, _, list_live) = req(
        &app_on,
        "GET",
        "/v1/meetings",
        Some(&host_cookie),
        None,
        None,
        None,
    )
    .await;
    let found_item = list_live["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == meeting_id.to_string())
        .unwrap();
    assert_eq!(found_item["activeRecording"]["id"], rec_id.to_string());
    let (_, _, join_live) = req(
        &app_on,
        "POST",
        &format!("/v1/meetings/{meeting_id}/join"),
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(join_live["activeRecording"]["id"], rec_id.to_string());

    let (st, _, already_err) = req(
        &app_on,
        "POST",
        &start_path,
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(already_err["error"]["code"], "recording_already_active");

    let (_, _, second_m) = req(
        &app_on,
        "POST",
        "/v1/meetings",
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        Some("application/json"),
        Some(
            &json!({ "kind": "scheduled", "title": "Second Sync", "participantIds": [] })
                .to_string(),
        ),
    )
    .await;
    let second_id = second_m["id"].as_str().unwrap();
    assert_eq!(
        req(
            &app_on,
            "POST",
            &format!("/v1/meetings/{second_id}/join"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, hdrs, busy_err) = req(
        &app_on,
        "POST",
        &format!("/v1/meetings/{second_id}/recordings"),
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        hdrs.get(header::RETRY_AFTER),
        Some(&HeaderValue::from_static("60"))
    );
    assert_eq!(busy_err["error"]["code"], "recording_busy");

    // 6. Flag-off / no-blobs still allow list, download (flag-off only), stop, and delete.
    assert_eq!(
        req(
            &app_flag_off,
            "GET",
            &start_path,
            Some(&member_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app_no_blobs,
            "GET",
            &start_path,
            Some(&member_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app_flag_off,
            "GET",
            &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/download"),
            Some(&member_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    // Without object storage download is 503 even with the flag on and valid ids.
    let (st, hdrs, no_blobs_err) = req(
        &app_no_blobs_flag_on,
        "GET",
        &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/download"),
        Some(&member_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        hdrs.get(header::RETRY_AFTER),
        Some(&HeaderValue::from_static("60"))
    );
    assert_eq!(no_blobs_err["error"]["code"], "unavailable");

    // Stop non-host on missing rec -> 404 before 403; non-host on real rec -> 403; stop with flag off -> 200 stopping!
    assert_eq!(
        req(
            &app_flag_off,
            "POST",
            &format!("/v1/meetings/{meeting_id}/recordings/{dummy_rec}/stop"),
            Some(&member_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app_flag_off,
            "POST",
            &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/stop"),
            Some(&member_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (st, _, stopped) = req(
        &app_flag_off,
        "POST",
        &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/stop"),
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        Some("application/json"),
        Some("{}"),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stopped["status"], "stopping");

    // Stopping an already `stopping` recording is idempotent: 200 again.
    let (st, _, stopped_again) = req(
        &app_flag_off,
        "POST",
        &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/stop"),
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stopped_again["status"], "stopping");

    // Active recording delete refuses 409 `conflict`; mark `ready` with a real blob and test inline + attachment download + delete!
    assert_eq!(
        req(
            &app_flag_off,
            "DELETE",
            &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let blob_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, detected_type, filename, status, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 4096, 'video/mp4', 'video/mp4', 'recording.mp4', 'ready', $4, now() + interval '1 day', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![3_u8; 32])
    .bind(format!("egress/{}/{}.mp4", org_id.hyphenated(), rec_id.hyphenated()))
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE meeting_recordings \
         SET status = 'ready', blob_id = $2, ended_at = now(), size_bytes = 4096, duration_seconds = 15 \
         WHERE id = $1",
    )
    .bind(rec_id)
    .bind(blob_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // Active recording is now null after transition to ready.
    let (_, _, d_ready) = req(
        &app_on,
        "GET",
        &format!("/v1/meetings/{meeting_id}"),
        Some(&member_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(d_ready["activeRecording"], Value::Null);

    // Download default (inline) and attachment both return 200 with Cache-Control: no-store.
    let (st, hdrs, dl_inline) = req(
        &app_flag_off,
        "GET",
        &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/download"),
        Some(&member_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get(header::CACHE_CONTROL),
        Some(&HeaderValue::from_static("no-store"))
    );
    assert!(
        dl_inline["download"]["url"]
            .as_str()
            .unwrap()
            .contains("inline")
    );

    let (st, hdrs, dl_att) = req(
        &app_on,
        "GET",
        &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/download?disposition=attachment"),
        Some(&member_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get(header::CACHE_CONTROL),
        Some(&HeaderValue::from_static("no-store"))
    );
    assert!(
        dl_att["download"]["url"]
            .as_str()
            .unwrap()
            .contains("attachment")
    );

    // Quota exhaustion while the 4096-byte recording exists returns 409 `recording_storage_limit_reached`.
    let app_tiny_quota = build_app(
        db.pool.clone(),
        Arc::clone(&auth_svc),
        true,
        true,
        true,
        100,
    );
    let (st, _, quota_err) = req(
        &app_tiny_quota,
        "POST",
        &start_path,
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        quota_err["error"]["code"],
        "recording_storage_limit_reached"
    );

    // A `ready` recording whose blob is not `ready` surfaces the blob error (409 conflict).
    // A dangling blob_id cannot occur: fk_meeting_recordings_blob forbids it.
    let pending_blob = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 4096, 'video/mp4', 'recording.mp4', 'pending', NULL, now() + interval '1 day', NULL)",
    )
    .bind(pending_blob)
    .bind(org_id)
    .bind(vec![4_u8; 32])
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE meeting_recordings SET blob_id = $2 WHERE id = $1")
        .bind(rec_id)
        .bind(pending_blob)
        .execute(&db.pool)
        .await
        .unwrap();
    let (st, _, blob_err) = req(
        &app_on,
        "GET",
        &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/download"),
        Some(&member_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(blob_err["error"]["code"], "conflict");
    sqlx::query("UPDATE meeting_recordings SET blob_id = $2 WHERE id = $1")
        .bind(rec_id)
        .bind(blob_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // Outsider (org admin, no participant row) gets 404 on list and download of a real meeting.
    assert_eq!(
        req(
            &app_on,
            "GET",
            &start_path,
            Some(&outsider_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}/download"),
            Some(&outsider_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    // Delete with flag off succeeds (204), and non-host on missing recording gets 404.
    assert_eq!(
        req(
            &app_flag_off,
            "DELETE",
            &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        req(
            &app_flag_off,
            "DELETE",
            &format!("/v1/meetings/{meeting_id}/recordings/{rec_id}"),
            Some(&member_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    // 7. Call guards on every route: outsider 404, participant 409 on list/download,
    // non-host participant 403 and host 409 on stop/delete.
    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{call_id}/recordings"),
            Some(&member_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{call_id}/recordings"),
            Some(&outsider_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{call_id}/recordings/{dummy_rec}/download"),
            Some(&member_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        req(
            &app_on,
            "GET",
            &format!("/v1/meetings/{call_id}/recordings/{dummy_rec}/download"),
            Some(&outsider_cookie),
            None,
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app_on,
            "POST",
            &format!("/v1/meetings/{call_id}/recordings/{dummy_rec}/stop"),
            Some(&member_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (st, _, call_stop_err) = req(
        &app_on,
        "POST",
        &format!("/v1/meetings/{call_id}/recordings/{dummy_rec}/stop"),
        Some(&host_cookie),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(call_stop_err["error"]["code"], "conflict");
    assert_eq!(
        req(
            &app_on,
            "DELETE",
            &format!("/v1/meetings/{call_id}/recordings/{dummy_rec}"),
            Some(&member_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app_on,
            "DELETE",
            &format!("/v1/meetings/{call_id}/recordings/{dummy_rec}"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::CONFLICT
    );

    // 8. A recording whose file is still being put together reads as `processing` and may be
    // deleted by its host. Its change event says the same.
    let (session_number, room_name): (i32, String) =
        sqlx::query_as("SELECT session_number, livekit_room_name FROM meetings WHERE id = $1")
            .bind(meeting_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let composing_id = Uuid::now_v7();
    let mut tx = db.pool.begin().await.unwrap();
    assert!(
        insert_starting_rust(
            &mut tx,
            &NewRecording {
                id: composing_id,
                org_id,
                meeting_id,
                session_number,
                livekit_room_name: room_name,
                started_by: Some(host_id),
            },
            &[5_u8; 32],
            "0a1b2c3d",
        )
        .await
        .unwrap()
    );
    sqlx::query(
        "INSERT INTO meeting_recording_log_objects \
             (recording_id, org_id, fence, seq, first_us, last_us, bytes, sha256) \
         VALUES ($1, $2, 1, 0, 1000, 2000, 4096, $3)",
    )
    .bind(composing_id)
    .bind(org_id)
    .bind(vec![9_u8; 32])
    .execute(&mut *tx)
    .await
    .unwrap();
    assert!(
        to_composing(
            &mut tx,
            composing_id,
            RecordingEndReason::HostStopped,
            Some(12)
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
    let raw_status: String =
        sqlx::query_scalar("SELECT status FROM meeting_recordings WHERE id = $1")
            .bind(composing_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(raw_status, "composing");

    let composing_in_list = |list: &Value| {
        list["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == composing_id.to_string())
            .cloned()
    };
    let database_ms = "SELECT trunc(extract(epoch FROM clock_timestamp()) * 1000)::bigint";
    let asked_ms: i64 = sqlx::query_scalar(database_ms)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let (st, _, list) = req(
        &app_on,
        "GET",
        &start_path,
        Some(&host_cookie),
        None,
        None,
        None,
    )
    .await;
    let answered_ms: i64 = sqlx::query_scalar(database_ms)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(st, StatusCode::OK);
    let item = composing_in_list(&list).expect("the composing recording is listed");
    assert_eq!(item["status"], "processing");
    assert_eq!(item["isDeletable"], true);
    assert_eq!(item["isDelayed"], false);
    // 12 seconds of recording and nothing ahead: one step of 5 minutes.
    let from_ms: i64 = sqlx::query_scalar(
        "SELECT round(extract(epoch FROM $1::timestamptz) * 1000)::bigint - 300000",
    )
    .bind(item["expectedReadyAt"].as_str().unwrap())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!((asked_ms..=answered_ms).contains(&from_ms), "{item}");
    assert_eq!(item["durationSeconds"], 12);
    // A new row misses nothing.
    assert_eq!(item["hasMissingPeople"], false);
    assert_eq!(item["hasMissingPictures"], false);
    // What a recorder left out is read from the row, each of the two on its own.
    for (people, pictures) in [(true, false), (false, true)] {
        sqlx::query(
            "UPDATE meeting_recordings SET missing_people = $2, missing_pictures = $3 \
             WHERE id = $1",
        )
        .bind(composing_id)
        .bind(people)
        .bind(pictures)
        .execute(&db.pool)
        .await
        .unwrap();
        let (_, _, list) = req(
            &app_on,
            "GET",
            &start_path,
            Some(&host_cookie),
            None,
            None,
            None,
        )
        .await;
        let item = composing_in_list(&list).unwrap();
        assert_eq!(item["hasMissingPeople"], people);
        assert_eq!(item["hasMissingPictures"], pictures);
    }

    let changed: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox_events \
         WHERE event_type = 'meeting.recording_changed' AND payload->>'recordingId' = $1 \
         ORDER BY id DESC LIMIT 1",
    )
    .bind(composing_id.to_string())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(changed["status"], "processing");
    assert_eq!(changed["isDeletable"], true);

    // Once a run failed, the list says that the file takes longer.
    sqlx::query(
        "UPDATE meeting_recording_jobs SET first_failed_at = now() \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(composing_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let (_, _, list) = req(
        &app_on,
        "GET",
        &start_path,
        Some(&member_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(composing_in_list(&list).unwrap()["isDelayed"], true);

    assert_eq!(
        req(
            &app_on,
            "DELETE",
            &format!("/v1/meetings/{meeting_id}/recordings/{composing_id}"),
            Some(&member_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app_on,
            "DELETE",
            &format!("/v1/meetings/{meeting_id}/recordings/{composing_id}"),
            Some(&host_cookie),
            Some(WEB_ORIGIN),
            None,
            None
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let (_, _, list) = req(
        &app_on,
        "GET",
        &start_path,
        Some(&host_cookie),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(composing_in_list(&list), None);

    db.finish().await;
}
