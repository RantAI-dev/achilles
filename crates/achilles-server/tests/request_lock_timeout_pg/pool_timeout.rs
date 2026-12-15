//! PostgreSQL acceptance tests for pool acquire timeouts, single-connection execution,
//! auth rate-limiter refunds, and notification/calendar transaction boundaries.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::{AuthService, OrgRole};
use achilles_blobs::BlobService;
use achilles_calendar::{Caller as CalendarCaller, CreateEvent, EventService};
use achilles_contacts::Caller as ContactsCaller;
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_contacts::departments::{CreateDepartment, DepartmentService};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{
    ConferenceError, ConferenceLink, ConferenceProvisioner, ProvisionConferenceRequest,
};
use achilles_core::request_id::RequestId;
use achilles_message::{
    Caller as ChatCaller, CreateChannelInput, MessageService, SendMessageInput,
};
use achilles_notify::{
    BoxFuture, Caller as NotifyCaller, NotificationEvent, NotificationPublisher,
    NotificationRegistry, NotificationService, NotificationSource, SourceAction, SourceError,
    SourceEvent, TargetRef, Viewer,
};
use achilles_perm::PgPermissionService;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::TicketSettings;
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use axum::Router;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use super::fixtures::{base_case, insert_notification};
use super::support::{
    Captured, Case, PASSWORD, SharedDb, WEB_ORIGIN, auth_service_for, blob_service_for,
    build_router, client, execute_case, global_snapshot, hold_pool_connection, invite_member,
    make_org, probe_text, terminate_lock_waiters, warm_limited_pool,
};

const FORBIDDEN_POOL_TEXT: [&str; 4] = ["pool", "timeout", "sqlx", "SQL"];

struct PoolProbe {
    pool: PgPool,
}

impl ReadinessProbe for PoolProbe {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        Box::pin(async move {
            sqlx::query("SELECT 1")
                .execute(&self.pool)
                .await
                .map(|_| ())
                .map_err(|err| ProbeError::new(err.to_string()))
        })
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

struct CountingPublisher {
    count: AtomicUsize,
}

impl CountingPublisher {
    fn new() -> Self {
        Self {
            count: AtomicUsize::new(0),
        }
    }

    fn calls(&self) -> usize {
        self.count.load(Ordering::SeqCst)
    }
}

impl NotificationPublisher for CountingPublisher {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, _event: NotificationEvent) {
        self.count.fetch_add(1, Ordering::SeqCst);
    }
}

struct DbQuerySource {
    pool: PgPool,
}

impl NotificationSource for DbQuerySource {
    fn key(&self) -> &'static str {
        "db_query"
    }
    fn event_types(&self) -> &'static [&'static str] {
        &[]
    }
    fn on_event<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn visible<'a>(
        &'a self,
        _viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, i32>("SELECT 1")
                .fetch_one(&self.pool)
                .await?;
            Ok(vec![true; targets.len()])
        })
    }
}

struct FailingSource;

impl NotificationSource for FailingSource {
    fn key(&self) -> &'static str {
        "failing"
    }
    fn event_types(&self) -> &'static [&'static str] {
        &[]
    }
    fn on_event<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn visible<'a>(
        &'a self,
        _viewer: &'a Viewer,
        _targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async { Err(SourceError::Other("visibility check failed".to_owned())) })
    }
}

struct ChurningSource {
    pool: PgPool,
    offset_secs: i64,
}

impl NotificationSource for ChurningSource {
    fn key(&self) -> &'static str {
        "churn"
    }
    fn event_types(&self) -> &'static [&'static str] {
        &[]
    }
    fn on_event<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn visible<'a>(
        &'a self,
        viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO notifications \
                 (id, org_id, recipient_id, source, kind, target_type, target_id, source_event_id, is_silent, occurred_at) \
                 VALUES ($1, $2, $3, 'churn', 'test_notice', 'message', $4, $5, false, now() + ($6 * interval '1 second'))",
            )
            .bind(Uuid::now_v7())
            .bind(viewer.org_id)
            .bind(viewer.user_id)
            .bind(Uuid::now_v7())
            .bind(Uuid::now_v7())
            .bind(self.offset_secs)
            .execute(&self.pool)
            .await?;
            Ok(vec![true; targets.len()])
        })
    }
}

struct StubConferenceProvisioner;

impl ConferenceProvisioner for StubConferenceProvisioner {
    fn provision<'a>(
        &'a self,
        _request: ProvisionConferenceRequest,
    ) -> achilles_core::meetings::BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            let meeting_id = Uuid::now_v7();
            Ok(ConferenceLink {
                meeting_id,
                join_url: format!("https://meet.test/{meeting_id}"),
            })
        })
    }

    fn cancel<'a>(
        &'a self,
        _org_id: Uuid,
        _meeting_id: Uuid,
    ) -> achilles_core::meetings::BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async { Ok(()) })
    }

    fn event_cancelled<'a>(
        &'a self,
        _org_id: Uuid,
        _meeting_id: Uuid,
    ) -> achilles_core::meetings::BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async { Ok(()) })
    }
}

fn build_router_with(
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    probe: Arc<dyn ReadinessProbe>,
    registry: Arc<NotificationRegistry>,
    publisher: Arc<dyn NotificationPublisher>,
) -> Router {
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let blobs: Arc<BlobService> = blob_service_for(&pool, Arc::clone(&perm));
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
    let notify = Arc::new(Notify::new());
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
        Arc::clone(&notify),
        Some(Arc::clone(&blobs)),
    );
    let notifications = NotificationsState::new(auth.clone(), pool, registry, publisher);
    build_app_for_env(
        AppState::new(probe, Duration::from_millis(100)),
        org,
        Some(blobs),
        ws,
        chat,
        notifications,
        AppEnv::Test,
        None,
    )
}

fn assert_pool_unavailable(case: &Case, captured: &Captured, failures: &mut Vec<String>) {
    let name = case.name;
    if captured.status.as_u16() != 503 {
        failures.push(format!(
            "{name}: status {} (expected 503), body: {}",
            captured.status, captured.body
        ));
        return;
    }
    if captured.retry_after.as_deref() != Some("5") {
        failures.push(format!(
            "{name}: Retry-After {:?} (expected \"5\")",
            captured.retry_after
        ));
    }
    match serde_json::from_str::<Value>(&captured.body) {
        Ok(body) => {
            let Some(error) = body.get("error") else {
                failures.push(format!(
                    "{name}: no error object in body: {}",
                    captured.body
                ));
                return;
            };
            if error.get("code").and_then(Value::as_str) != Some("unavailable") {
                failures.push(format!("{name}: error.code is not unavailable: {error}"));
            }
            if error.get("message").and_then(Value::as_str).is_none() {
                failures.push(format!("{name}: error.message missing: {error}"));
            }
            match error.get("requestId").and_then(Value::as_str) {
                Some(request_id) if !request_id.is_empty() => {
                    if captured.request_id.as_deref() != Some(request_id) {
                        failures.push(format!(
                            "{name}: requestId {request_id:?} differs from X-Request-Id header {:?}",
                            captured.request_id
                        ));
                    }
                }
                _ => failures.push(format!("{name}: error.requestId missing: {error}")),
            }
        }
        Err(err) => failures.push(format!(
            "{name}: body is not JSON ({err}): {}",
            captured.body
        )),
    }
    for forbidden in FORBIDDEN_POOL_TEXT {
        if captured.body.contains(forbidden) {
            failures.push(format!(
                "{name}: body contains internal text {forbidden:?}: {}",
                captured.body
            ));
        }
    }
}

/// Checks a direct-service error mapped through `ApiError`: 503 `unavailable`, `Retry-After: 5`,
/// and no internal text in the client message.
fn assert_api_unavailable(name: &str, api: &ApiError, failures: &mut Vec<String>) {
    if api.status() != 503 {
        failures.push(format!("{name}: status {} (expected 503)", api.status()));
    }
    if api.code() != ErrorCode::Unavailable {
        failures.push(format!(
            "{name}: code {:?} (expected Unavailable)",
            api.code()
        ));
    }
    if api.retry_after() != Some(5) {
        failures.push(format!(
            "{name}: retry_after {:?} (expected Some(5))",
            api.retry_after()
        ));
    }
    let message = api.public_message();
    for forbidden in FORBIDDEN_POOL_TEXT {
        if message.contains(forbidden) {
            failures.push(format!(
                "{name}: public message contains internal text {forbidden:?}: {message}"
            ));
            break;
        }
    }
}

async fn insert_notification_with_source(
    pool: &PgPool,
    org_id: Uuid,
    user_id: Uuid,
    source: &str,
    offset_secs: i64,
) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO notifications \
         (id, org_id, recipient_id, source, kind, target_type, target_id, source_event_id, is_silent, occurred_at) \
         VALUES ($1, $2, $3, $4, 'test_notice', 'message', $5, $6, false, now() + ($7 * interval '1 second'))",
    )
    .bind(id)
    .bind(org_id)
    .bind(user_id)
    .bind(source)
    .bind(Uuid::now_v7())
    .bind(Uuid::now_v7())
    .bind(offset_secs)
    .execute(pool)
    .await
    .expect("insert notification");
    id
}

#[tokio::test]
async fn pool_exhaustion_answers_503_unavailable_writes_nothing_and_recovers() {
    let db = SharedDb::with_acquire_timeout(2, Duration::from_millis(350)).await;
    let setup_auth = auth_service_for(&db.pool);
    let auth_svc = auth_service_for(db.limited_pool());
    let registry = Arc::new(
        NotificationRegistry::new()
            .register(Arc::new(DbQuerySource {
                pool: db.limited_pool().clone(),
            }))
            .unwrap(),
    );
    let app = build_router_with(
        db.limited_pool().clone(),
        auth_svc.clone(),
        Arc::new(PoolProbe {
            pool: db.limited_pool().clone(),
        }),
        registry,
        Arc::new(CountingPublisher::new()),
    );

    let org = make_org(&db, &setup_auth, "poolexhaust").await;
    let (member_id, member_cookie) = invite_member(
        &db,
        &setup_auth,
        org.org_id,
        org.owner_id,
        "pool-member@acme.test",
        "Pool Member",
    )
    .await;
    let notif_id = insert_notification(&db, org.org_id, member_id).await;
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let msgs = MessageService::new(db.pool.clone(), perm, Arc::new(Notify::new()));
    let channel = msgs
        .create_channel(
            &ChatCaller {
                user_id: org.owner_id,
                org_id: org.org_id,
                role: OrgRole::Owner,
                request_id: Some(RequestId::from_header(Some("req-pool-setup"))),
            },
            CreateChannelInput {
                is_external: false,
                name: "pool-chat".to_owned(),
                description: String::new(),
                member_ids: vec![member_id.to_string()],
            },
        )
        .await
        .expect("create channel");

    let mut cases: Vec<Case> = Vec::new();
    {
        let mut c = base_case("auth login", "POST", "/v1/auth/login".to_owned());
        c.body = Some(json!({ "email": "pool-member@acme.test", "password": PASSWORD }));
        c.expect_status = 200;
        c.probes = vec![(
            "member sessions".to_owned(),
            format!("SELECT count(*)::text FROM sessions WHERE user_id = '{member_id}'"),
        )];
        cases.push(c);
    }
    {
        let mut c = base_case(
            "notifications mark read",
            "POST",
            format!("/v1/notifications/{notif_id}/read"),
        );
        c.cookie = Some(member_cookie.clone());
        c.expect_status = 204;
        c.probes = vec![(
            "notification read".to_owned(),
            format!(
                "SELECT (read_at IS NOT NULL)::text FROM notifications WHERE id = '{notif_id}'"
            ),
        )];
        cases.push(c);
    }
    {
        let mut c = base_case(
            "notifications mark all read",
            "POST",
            "/v1/notifications/read-all".to_owned(),
        );
        c.cookie = Some(member_cookie.clone());
        c.body = Some(json!({ "upToOccurredAt": null }));
        c.expect_status = 200;
        cases.push(c);
    }
    {
        let mut c = base_case(
            "chat send message",
            "POST",
            format!("/v1/conversations/{}/messages", channel.id),
        );
        c.cookie = Some(member_cookie.clone());
        c.headers = vec![("idempotency-key".to_owned(), "pool-msg-1".to_owned())];
        c.body = Some(json!({ "body": "hello pool" }));
        c.expect_status = 201;
        c.probes = vec![(
            "chat messages".to_owned(),
            format!(
                "SELECT count(*)::text FROM messages WHERE conversation_id = '{}'",
                channel.id
            ),
        )];
        cases.push(c);
    }
    {
        let mut c = base_case(
            "org create department",
            "POST",
            "/v1/departments".to_owned(),
        );
        c.cookie = Some(org.owner_cookie.clone());
        c.body = Some(json!({ "name": "Pool Dept" }));
        c.expect_status = 201;
        c.probes = vec![(
            "departments".to_owned(),
            format!(
                "SELECT count(*)::text FROM departments WHERE org_id = '{}'",
                org.org_id
            ),
        )];
        cases.push(c);
    }
    {
        let mut c = base_case(
            "calendar create event",
            "POST",
            "/v1/calendar/events".to_owned(),
        );
        c.cookie = Some(org.owner_cookie.clone());
        c.body = Some(json!({
            "title": "Pool Event",
            "startLocal": "2036-06-15T10:00:00",
            "timeZone": "UTC",
            "durationMinutes": 30
        }));
        c.expect_status = 201;
        c.probes = vec![(
            "calendar events".to_owned(),
            format!(
                "SELECT count(*)::text FROM calendar_events WHERE org_id = '{}'",
                org.org_id
            ),
        )];
        cases.push(c);
    }

    let before_global = global_snapshot(&db.pool).await;
    let mut before_probes = Vec::new();
    for case in &cases {
        for (label, sql) in &case.probes {
            before_probes.push((
                format!("{}: {label}", case.name),
                probe_text(&db.pool, sql).await,
            ));
        }
    }

    // Hold every connection of the short-limit pool longer than acquire_timeout.
    let c1 = hold_pool_connection(db.limited_pool(), "connection 1").await;
    let c2 = hold_pool_connection(db.limited_pool(), "connection 2").await;

    let mut failures = Vec::new();
    let health = execute_case(&app, &base_case("health", "GET", "/health".to_owned())).await;
    if health.status.as_u16() != 200 {
        failures.push(format!("GET /health while exhausted: {}", health.status));
    }

    let ready = execute_case(&app, &base_case("ready", "GET", "/ready".to_owned())).await;
    if ready.status.as_u16() != 503 || ready.retry_after.as_deref() != Some("5") {
        failures.push(format!(
            "GET /ready while exhausted: status {}, Retry-After {:?}, body {}",
            ready.status, ready.retry_after, ready.body
        ));
    } else if serde_json::from_str::<Value>(&ready.body).ok()
        != Some(json!({ "status": "degraded", "checks": { "postgres": "failed" } }))
    {
        failures.push(format!("GET /ready unexpected body: {}", ready.body));
    }

    for case in &cases {
        let captured = execute_case(&app, case).await;
        assert_pool_unavailable(case, &captured, &mut failures);
    }

    drop(c1);
    drop(c2);

    let after_global = global_snapshot(&db.pool).await;
    if after_global != before_global {
        failures.push(format!(
            "global counts changed while pool exhausted: {before_global:?} -> {after_global:?}"
        ));
    }
    let mut after_probes = Vec::new();
    for case in &cases {
        for (label, sql) in &case.probes {
            after_probes.push((
                format!("{}: {label}", case.name),
                probe_text(&db.pool, sql).await,
            ));
        }
    }
    if after_probes != before_probes {
        failures.push(format!(
            "target probes changed while pool exhausted: {before_probes:?} -> {after_probes:?}"
        ));
    }

    for case in &cases {
        let captured = execute_case(&app, case).await;
        if captured.status.as_u16() != case.expect_status {
            failures.push(format!(
                "{}: after pool release status {} (expected {}), body: {}",
                case.name, captured.status, case.expect_status, captured.body
            ));
        }
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "pool exhaustion failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[tokio::test]
async fn pool_exhaustion_answers_503_for_post_auth_service_calls_and_writes_nothing() {
    let db = SharedDb::with_acquire_timeout(2, Duration::from_millis(350)).await;
    let auth_svc = auth_service_for(&db.pool);
    let org = make_org(&db, &auth_svc, "poolservice").await;
    let (member_id, _member_cookie) = invite_member(
        &db,
        &auth_svc,
        org.org_id,
        org.owner_id,
        "pool-service-member@acme.test",
        "Pool Service Member",
    )
    .await;

    let setup_perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let setup_msgs = MessageService::new(db.pool.clone(), setup_perm, Arc::new(Notify::new()));
    let channel = setup_msgs
        .create_channel(
            &ChatCaller {
                user_id: org.owner_id,
                org_id: org.org_id,
                role: OrgRole::Owner,
                request_id: Some(RequestId::from_header(Some("req-pool-svc-setup"))),
            },
            CreateChannelInput {
                is_external: false,
                name: "pool-service-chat".to_owned(),
                description: String::new(),
                member_ids: vec![member_id.to_string()],
            },
        )
        .await
        .expect("create channel before exhaustion");
    let perm = Arc::new(PgPermissionService::new(db.limited_pool().clone()));
    let msgs = MessageService::new(db.limited_pool().clone(), perm, Arc::new(Notify::new()));
    let notify_svc = NotificationService::new(
        db.limited_pool().clone(),
        Arc::new(NotificationRegistry::new()),
        Arc::new(CountingPublisher::new()),
    );
    let notif_id =
        insert_notification_with_source(&db.pool, org.org_id, member_id, "db_query", -7200).await;

    let probe_sqls: [(String, String); 4] = [
        (
            "notification read".to_owned(),
            format!(
                "SELECT (read_at IS NOT NULL)::text FROM notifications WHERE id = '{notif_id}'"
            ),
        ),
        (
            "chat messages".to_owned(),
            format!(
                "SELECT count(*)::text FROM messages WHERE conversation_id = '{}'",
                channel.id
            ),
        ),
        (
            "departments".to_owned(),
            format!(
                "SELECT count(*)::text FROM departments WHERE org_id = '{}'",
                org.org_id
            ),
        ),
        (
            "calendar events".to_owned(),
            format!(
                "SELECT count(*)::text FROM calendar_events WHERE org_id = '{}'",
                org.org_id
            ),
        ),
    ];
    async fn probe_all(pool: &PgPool, sqls: &[(String, String)]) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for (label, sql) in sqls {
            out.push((label.clone(), probe_text(pool, sql).await));
        }
        out
    }
    let before_global = global_snapshot(&db.pool).await;
    let before_probes = probe_all(&db.pool, &probe_sqls).await;

    // Hold every connection of the short-limit pool longer than acquire_timeout. These calls run
    // the services directly, so a 503 must come from the pool touch after authentication, not an
    // extractor.
    let c1 = hold_pool_connection(db.limited_pool(), "connection 1").await;
    let c2 = hold_pool_connection(db.limited_pool(), "connection 2").await;

    let notify_caller = NotifyCaller {
        org_id: org.org_id,
        user_id: member_id,
        is_guest: false,
    };
    let member_caller = ChatCaller {
        user_id: member_id,
        org_id: org.org_id,
        role: OrgRole::Member,
        request_id: Some(RequestId::from_header(Some("req-pool-svc-chat"))),
    };
    let owner_caller = ContactsCaller {
        user_id: org.owner_id,
        org_id: org.org_id,
        role: OrgRole::Owner,
        request_id: Some(RequestId::from_header(Some("req-pool-svc-org"))),
    };
    let calendar_caller = CalendarCaller {
        user_id: org.owner_id,
        org_id: org.org_id,
        role: OrgRole::Owner,
        request_id: Some(RequestId::from_header(Some("req-pool-svc-cal"))),
    };

    let mut failures = Vec::new();

    let err = notify_svc
        .mark_read(&notify_caller, notif_id)
        .await
        .expect_err("mark_read must fail with the pool exhausted");
    assert_api_unavailable(
        "notifications mark_read",
        &ApiError::from(err),
        &mut failures,
    );

    let err = notify_svc
        .mark_all_read(&notify_caller, None)
        .await
        .expect_err("mark_all_read must fail with the pool exhausted");
    assert_api_unavailable(
        "notifications mark_all_read",
        &ApiError::from(err),
        &mut failures,
    );

    let err = msgs
        .send_message(
            &member_caller,
            channel.id,
            SendMessageInput {
                body: "pool exhausted send".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("pool-svc-msg-1".to_owned()),
                thread_root_id: None,
                mention_user_ids: Vec::new(),
                mention_groups: Vec::new(),
                has_mention_all: false,
            },
        )
        .await
        .expect_err("send_message must fail with the pool exhausted");
    assert_api_unavailable("chat send_message", &ApiError::from(err), &mut failures);

    let err = DepartmentService::new(db.limited_pool().clone())
        .create(
            &owner_caller,
            CreateDepartment {
                name: "Pool Service Dept".to_owned(),
                parent_id: None,
                head_id: None,
            },
        )
        .await
        .expect_err("department create must fail with the pool exhausted");
    assert_api_unavailable(
        "contacts create department",
        &ApiError::from(err),
        &mut failures,
    );

    let err = EventService::new(db.limited_pool().clone())
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Pool Service Event".to_owned(),
                start_local: Some("2036-06-15T10:00:00".to_owned()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                ..Default::default()
            },
        )
        .await
        .expect_err("calendar create must fail with the pool exhausted");
    assert_api_unavailable("calendar create event", &ApiError::from(err), &mut failures);

    drop(c1);
    drop(c2);

    let after_global = global_snapshot(&db.pool).await;
    if after_global != before_global {
        failures.push(format!(
            "global counts changed while pool exhausted: {before_global:?} -> {after_global:?}"
        ));
    }
    let after_probes = probe_all(&db.pool, &probe_sqls).await;
    if after_probes != before_probes {
        failures.push(format!(
            "target probes changed while pool exhausted: {before_probes:?} -> {after_probes:?}"
        ));
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "post-auth pool exhaustion failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[tokio::test]
async fn accept_invite_rolls_back_atomically_when_load_me_fails() {
    let db = SharedDb::new(8).await;
    let auth_svc = auth_service_for(&db.pool);
    let app = build_router(db.pool.clone(), auth_svc.clone());
    let org = make_org(&db, &auth_svc, "inviteatomic").await;

    let user_id = Uuid::now_v7();
    let mut tx = db.pool.begin().await.expect("begin invite tx");
    let audit = achilles_audit::AuditContext {
        actor: achilles_audit::Actor::system(),
        request_id: None,
    };
    let prepared = auth_svc
        .prepare_invite_with_id(
            &mut tx,
            user_id,
            achilles_auth::NewInvite {
                org_id: org.org_id,
                email: "atomic-invite@acme.test".to_owned(),
                display_name: "Atomic Invite".to_owned(),
                role: OrgRole::Member,
                invited_by: Some(org.owner_id),
            },
            &audit,
        )
        .await
        .expect("prepare invite");
    tx.commit().await.expect("commit invite");
    let invite_token = prepared
        .link
        .rsplit_once("/invite/")
        .expect("invite link")
        .1
        .to_owned();

    // `load_me` reads `organizations.name`, whereas earlier `accept_invite` steps do not.
    sqlx::query("ALTER TABLE organizations RENAME COLUMN name TO name_gone_for_test")
        .execute(&db.pool)
        .await
        .expect("rename organization name column");

    let mut case = base_case(
        "accept invite with broken load_me",
        "POST",
        "/v1/auth/invites/accept".to_owned(),
    );
    case.body = Some(json!({ "token": invite_token, "password": PASSWORD }));
    let failed = execute_case(&app, &case).await;
    assert_eq!(failed.status.as_u16(), 500, "{}", failed.body);

    let (status, has_hash): (String, bool) =
        sqlx::query_as("SELECT status, password_hash IS NOT NULL FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_one(&db.pool)
            .await
            .expect("user row");
    assert_eq!(status, "invited");
    assert!(!has_hash);

    let consumed: bool = sqlx::query_scalar(
        "SELECT consumed_at IS NOT NULL FROM auth_tokens WHERE user_id = $1 AND kind = 'invite'",
    )
    .bind(user_id)
    .fetch_one(&db.pool)
    .await
    .expect("invite token row");
    assert!(!consumed);

    let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
        .bind(user_id)
        .fetch_one(&db.pool)
        .await
        .expect("session count");
    assert_eq!(sessions, 0);

    sqlx::query("ALTER TABLE organizations RENAME COLUMN name_gone_for_test TO name")
        .execute(&db.pool)
        .await
        .expect("restore organization name column");

    let ok = execute_case(&app, &case).await;
    assert_eq!(ok.status.as_u16(), 200, "{}", ok.body);

    db.finish().await;
}

#[tokio::test]
async fn login_pool_timeouts_preserve_email_failures_and_do_not_lock_out() {
    let db = SharedDb::with_acquire_timeout(1, Duration::from_millis(350)).await;
    let setup_auth = auth_service_for(&db.pool);
    let auth_svc = auth_service_for(db.limited_pool());
    let app = build_router(db.limited_pool().clone(), auth_svc.clone());
    let org = make_org(&db, &setup_auth, "loginpool").await;
    invite_member(
        &db,
        &setup_auth,
        org.org_id,
        org.owner_id,
        "nine-fails@acme.test",
        "Nine Fails",
    )
    .await;
    invite_member(
        &db,
        &setup_auth,
        org.org_id,
        org.owner_id,
        "fresh-pool@acme.test",
        "Fresh Pool",
    )
    .await;
    warm_limited_pool(&db).await;

    let mut wrong = base_case("wrong login", "POST", "/v1/auth/login".to_owned());
    wrong.body = Some(json!({ "email": "nine-fails@acme.test", "password": "wrong-password-123" }));
    for i in 0..9 {
        let resp = execute_case(&app, &wrong).await;
        assert_eq!(resp.status.as_u16(), 401, "attempt {i}: {}", resp.body);
    }

    // 10th attempt hits pool timeout -> 503, and refund leaves email failure count at 9.
    let held = hold_pool_connection(db.limited_pool(), "connection").await;
    let busy = execute_case(&app, &wrong).await;
    let mut failures = Vec::new();
    assert_pool_unavailable(&wrong, &busy, &mut failures);
    drop(held);
    assert!(
        failures.is_empty(),
        "pool timeout login failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );

    let tenth = execute_case(&app, &wrong).await;
    assert_eq!(tenth.status.as_u16(), 401, "{}", tenth.body);
    let eleventh = execute_case(&app, &wrong).await;
    assert_eq!(eleventh.status.as_u16(), 429, "{}", eleventh.body);

    // 10 pool-timed-out logins on a fresh email do not lock it out.
    let mut fresh_case = base_case("fresh login", "POST", "/v1/auth/login".to_owned());
    fresh_case.body = Some(json!({ "email": "fresh-pool@acme.test", "password": PASSWORD }));
    let held = hold_pool_connection(db.limited_pool(), "connection").await;
    for _ in 0..10 {
        let resp = execute_case(&app, &fresh_case).await;
        assert_eq!(resp.status.as_u16(), 503, "{}", resp.body);
    }
    drop(held);

    let after = execute_case(&app, &fresh_case).await;
    assert_eq!(after.status.as_u16(), 200, "{}", after.body);

    db.finish().await;
}

#[tokio::test]
async fn token_use_busy_attempts_do_not_consume_ip_limit() {
    // Pool timeouts on accept_invite and confirm_password_reset (30 = IP_LIMIT each).
    {
        let db = SharedDb::with_acquire_timeout(1, Duration::from_millis(350)).await;
        let setup_auth = auth_service_for(&db.pool);
        let auth_svc = auth_service_for(db.limited_pool());
        let app = build_router(db.limited_pool().clone(), auth_svc.clone());
        let org = make_org(&db, &setup_auth, "tokenpool").await;

        let mut tx = db.pool.begin().await.expect("begin tx");
        let inv = setup_auth
            .prepare_invite(
                &mut tx,
                achilles_auth::NewInvite {
                    org_id: org.org_id,
                    email: "token-inv@acme.test".to_owned(),
                    display_name: "Token Invite".to_owned(),
                    role: OrgRole::Member,
                    invited_by: Some(org.owner_id),
                },
            )
            .await
            .expect("prepare invite");
        tx.commit().await.expect("commit");
        let invite_token = inv.link.rsplit_once("/invite/").unwrap().1.to_owned();

        let (reset_user_id, _) = invite_member(
            &db,
            &setup_auth,
            org.org_id,
            org.owner_id,
            "token-reset@acme.test",
            "Token Reset",
        )
        .await;
        let mut tx = db.pool.begin().await.expect("begin tx");
        let reset = setup_auth
            .prepare_password_reset(&mut tx, reset_user_id, Some(org.owner_id))
            .await
            .expect("prepare reset");
        tx.commit().await.expect("commit");
        let reset_token = reset
            .link
            .rsplit_once("/reset-password/")
            .unwrap()
            .1
            .to_owned();

        let mut accept_case = base_case(
            "accept invite pool timeout",
            "POST",
            "/v1/auth/invites/accept".to_owned(),
        );
        accept_case.body = Some(json!({ "token": invite_token, "password": PASSWORD }));

        let mut reset_case = base_case(
            "confirm reset pool timeout",
            "POST",
            "/v1/auth/password-resets/confirm".to_owned(),
        );
        reset_case.body =
            Some(json!({ "token": reset_token, "password": "new-strong-password-1234" }));

        let held = hold_pool_connection(db.limited_pool(), "connection").await;
        for case in [&accept_case, &reset_case] {
            let mut handles = Vec::with_capacity(30);
            for _ in 0..30 {
                let app = app.clone();
                let case = case.clone();
                handles.push(tokio::spawn(async move { execute_case(&app, &case).await }));
            }
            for handle in handles {
                let r = handle.await.expect("pool timeout task");
                assert_eq!(r.status.as_u16(), 503, "{}", r.body);
            }
        }
        drop(held);

        let accepted = execute_case(&app, &accept_case).await;
        assert_eq!(accepted.status.as_u16(), 200, "{}", accepted.body);
        let reset_ok = execute_case(&app, &reset_case).await;
        assert_eq!(reset_ok.status.as_u16(), 204, "{}", reset_ok.body);

        db.finish().await;
    }

    // Lock timeouts on accept_invite and confirm_password_reset (30 concurrent requests = IP_LIMIT).
    {
        let db = SharedDb::new(32).await;
        let auth_svc = auth_service_for(&db.pool);
        let app = build_router(db.pool.clone(), auth_svc.clone());
        let org = make_org(&db, &auth_svc, "tokenlock").await;

        let mut tx = db.pool.begin().await.expect("begin tx");
        let inv = auth_svc
            .prepare_invite(
                &mut tx,
                achilles_auth::NewInvite {
                    org_id: org.org_id,
                    email: "lock-inv@acme.test".to_owned(),
                    display_name: "Lock Invite".to_owned(),
                    role: OrgRole::Member,
                    invited_by: Some(org.owner_id),
                },
            )
            .await
            .expect("prepare invite");
        tx.commit().await.expect("commit");
        let invite_token = inv.link.rsplit_once("/invite/").unwrap().1.to_owned();

        let (reset_user_id, _) = invite_member(
            &db,
            &auth_svc,
            org.org_id,
            org.owner_id,
            "lock-reset@acme.test",
            "Lock Reset",
        )
        .await;
        let mut tx = db.pool.begin().await.expect("begin tx");
        let reset = auth_svc
            .prepare_password_reset(&mut tx, reset_user_id, Some(org.owner_id))
            .await
            .expect("prepare reset");
        tx.commit().await.expect("commit");
        let reset_token = reset
            .link
            .rsplit_once("/reset-password/")
            .unwrap()
            .1
            .to_owned();

        let mut accept_case = base_case(
            "accept invite lock timeout",
            "POST",
            "/v1/auth/invites/accept".to_owned(),
        );
        accept_case.body = Some(json!({ "token": invite_token, "password": PASSWORD }));

        let mut reset_case = base_case(
            "confirm reset lock timeout",
            "POST",
            "/v1/auth/password-resets/confirm".to_owned(),
        );
        reset_case.body =
            Some(json!({ "token": reset_token, "password": "new-strong-password-1234" }));

        let mut blocker = db.pool.acquire().await.expect("acquire blocker");
        sqlx::query("BEGIN")
            .execute(&mut *blocker)
            .await
            .expect("begin blocker");
        sqlx::query("SELECT id FROM auth_tokens WHERE user_id IN ($1, $2) FOR UPDATE")
            .bind(inv.user_id)
            .bind(reset_user_id)
            .execute(&mut *blocker)
            .await
            .expect("lock auth_tokens");

        let mut handles = Vec::new();
        for i in 0..30 {
            let app = app.clone();
            let case = if i < 15 {
                accept_case.clone()
            } else {
                reset_case.clone()
            };
            handles.push(tokio::spawn(async move { execute_case(&app, &case).await }));
        }
        let responses = tokio::time::timeout(Duration::from_secs(20), async {
            let mut out = Vec::new();
            for handle in handles {
                out.push(handle.await.expect("task"));
            }
            out
        })
        .await
        .expect("all lock-timed-out token requests answered");
        if responses.iter().any(|r| r.status.as_u16() != 503) {
            terminate_lock_waiters(&db.pool).await;
        }
        sqlx::query("COMMIT")
            .execute(&mut *blocker)
            .await
            .expect("commit blocker");
        drop(blocker);

        for resp in &responses {
            assert_eq!(resp.status.as_u16(), 503, "{}", resp.body);
        }

        let accepted = execute_case(&app, &accept_case).await;
        assert_eq!(accepted.status.as_u16(), 200, "{}", accepted.body);
        let reset_ok = execute_case(&app, &reset_case).await;
        assert_eq!(reset_ok.status.as_u16(), 204, "{}", reset_ok.body);

        db.finish().await;
    }
}

#[tokio::test]
async fn single_connection_pool_completes_without_deadlock() {
    let db = SharedDb::with_acquire_timeout(1, Duration::from_secs(2)).await;
    let auth_svc = auth_service_for(&db.pool);

    // Bootstrap org and owner with max_connections(1).
    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let mut tx = db.pool.begin().await.expect("begin org tx");
    let owner_invite = create_org_with_owner(
        &mut tx,
        &auth_svc,
        OrgCreation::Bootstrap,
        org_id,
        "Single Pool Org",
        owner_id,
        "single-owner@acme.test",
        "Single Owner",
    )
    .await
    .expect("create org");
    tx.commit().await.expect("commit org");
    let owner_token = owner_invite.link.rsplit_once("/invite/").unwrap().1;
    let owner_session = auth_svc
        .accept_invite(owner_token, PASSWORD, None, &client())
        .await
        .expect("accept_invite on max_connections(1)");
    assert_eq!(owner_session.me.organization.id, org_id);

    let registry = Arc::new(
        NotificationRegistry::new()
            .register(Arc::new(DbQuerySource {
                pool: db.pool.clone(),
            }))
            .unwrap(),
    );
    let publisher = Arc::new(CountingPublisher::new());
    let notify_svc = NotificationService::new(db.pool.clone(), registry, publisher.clone());
    let caller = NotifyCaller {
        org_id,
        user_id: owner_id,
        is_guest: false,
    };

    // 1. mark_read on max_connections(1). A second unread row keeps `unread_groups` non-empty,
    // so the post-commit `visible_count` actually calls `DbQuerySource::visible` on the pool.
    let n1 = insert_notification_with_source(&db.pool, org_id, owner_id, "db_query", -7200).await;
    let _unread =
        insert_notification_with_source(&db.pool, org_id, owner_id, "db_query", -7200).await;
    let calls_before = publisher.calls();
    notify_svc
        .mark_read(&caller, n1)
        .await
        .expect("mark_read on max_connections(1)");
    assert_eq!(
        publisher.calls(),
        calls_before + 1,
        "mark_read must run the post-commit visibility check and publish on max_connections(1)"
    );

    // 2. mark_all_read(None) on max_connections(1).
    let _ = insert_notification_with_source(&db.pool, org_id, owner_id, "db_query", -7200).await;
    let remaining_none = notify_svc
        .mark_all_read(&caller, None)
        .await
        .expect("mark_all_read(None) on max_connections(1)");
    assert_eq!(remaining_none, 0);

    // 3. mark_all_read(Some(ts)) with a remaining unread notification whose source queries the DB pool.
    let _old = insert_notification_with_source(&db.pool, org_id, owner_id, "db_query", -7200).await;
    let _future =
        insert_notification_with_source(&db.pool, org_id, owner_id, "db_query", 7200).await;
    let cutoff: String = sqlx::query_scalar(
        "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
    )
    .fetch_one(&db.pool)
    .await
    .expect("cutoff");
    let remaining_some = notify_svc
        .mark_all_read(&caller, Some(&cutoff))
        .await
        .expect("mark_all_read(Some(ts)) on max_connections(1)");
    assert_eq!(remaining_some, 1);

    // 4. EventService::add_conference on max_connections(1).
    let cal_caller = CalendarCaller {
        user_id: owner_id,
        org_id,
        role: OrgRole::Owner,
        request_id: Some(RequestId::from_header(Some("req-cal-single"))),
    };
    let cal_svc =
        EventService::new(db.pool.clone()).with_conference(Arc::new(StubConferenceProvisioner));
    let created = cal_svc
        .create(
            &cal_caller,
            CreateEvent {
                title: "Single Conn Meeting".to_owned(),
                start_local: Some("2036-06-15T10:00:00".to_owned()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                ..Default::default()
            },
        )
        .await
        .expect("create event");
    let linked = cal_svc
        .add_conference(&cal_caller, created.id)
        .await
        .expect("add_conference on max_connections(1)");
    assert!(linked.conference.is_some());

    db.finish().await;
}

#[tokio::test]
async fn mark_read_succeeds_when_post_commit_visibility_fails() {
    let db = SharedDb::new(4).await;
    let auth_svc = auth_service_for(&db.pool);
    let registry = Arc::new(
        NotificationRegistry::new()
            .register(Arc::new(FailingSource))
            .unwrap(),
    );
    let publisher = Arc::new(CountingPublisher::new());
    let app = build_router_with(
        db.pool.clone(),
        auth_svc.clone(),
        Arc::new(PoolProbe {
            pool: db.pool.clone(),
        }),
        Arc::clone(&registry),
        publisher.clone(),
    );
    let org = make_org(&db, &auth_svc, "markreadfail").await;
    let notif_id =
        insert_notification_with_source(&db.pool, org.org_id, org.owner_id, "failing", 0).await;
    // A second unread row keeps `unread_groups` non-empty so post-commit `visible_count` calls
    // `FailingSource::visible`.
    let _remaining_id =
        insert_notification_with_source(&db.pool, org.org_id, org.owner_id, "failing", 60).await;

    let mut case = base_case(
        "mark read with failing post-commit visibility",
        "POST",
        format!("/v1/notifications/{notif_id}/read"),
    );
    case.cookie = Some(org.owner_cookie.clone());
    let captured = execute_case(&app, &case).await;
    assert_eq!(captured.status.as_u16(), 204, "{}", captured.body);

    let read: bool =
        sqlx::query_scalar("SELECT read_at IS NOT NULL FROM notifications WHERE id = $1")
            .bind(notif_id)
            .fetch_one(&db.pool)
            .await
            .expect("notification read state");
    assert!(read, "notification must remain marked read");
    assert_eq!(
        publisher.calls(),
        0,
        "WS push must be skipped on visibility error"
    );

    db.finish().await;
}

#[tokio::test]
async fn mark_all_read_rolls_back_on_visibility_failure_or_churn() {
    let db = SharedDb::new(4).await;
    let auth_svc = auth_service_for(&db.pool);
    let org = make_org(&db, &auth_svc, "markallfail").await;
    let caller = NotifyCaller {
        org_id: org.org_id,
        user_id: org.owner_id,
        is_guest: false,
    };
    let cutoff: String = sqlx::query_scalar(
        "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
    )
    .fetch_one(&db.pool)
    .await
    .expect("cutoff");

    // Case 1: visibility evaluation fails -> mark_all_read rolls back and saves nothing.
    {
        let to_mark =
            insert_notification_with_source(&db.pool, org.org_id, org.owner_id, "failing", -3600)
                .await;
        let _remaining =
            insert_notification_with_source(&db.pool, org.org_id, org.owner_id, "failing", 3600)
                .await;

        let registry = Arc::new(
            NotificationRegistry::new()
                .register(Arc::new(FailingSource))
                .unwrap(),
        );
        let svc = NotificationService::new(
            db.pool.clone(),
            registry,
            Arc::new(CountingPublisher::new()),
        );
        let err = svc
            .mark_all_read(&caller, Some(&cutoff))
            .await
            .expect_err("visibility failure must fail mark_all_read");
        let api = ApiError::from(err);
        assert_eq!(api.code(), ErrorCode::Internal);
        assert_eq!(api.status(), 500);

        let is_read: bool =
            sqlx::query_scalar("SELECT read_at IS NOT NULL FROM notifications WHERE id = $1")
                .bind(to_mark)
                .fetch_one(&db.pool)
                .await
                .expect("read state");
        assert!(
            !is_read,
            "visibility failure must roll back the mark_all_read update"
        );
    }

    // Case 2: 3 attempts exhaust with churning unseen targets -> 503 unavailable + Retry-After: 5, nothing saved.
    {
        sqlx::query("DELETE FROM notifications WHERE org_id = $1")
            .bind(org.org_id)
            .execute(&db.pool)
            .await
            .expect("clear notifications");

        let to_mark =
            insert_notification_with_source(&db.pool, org.org_id, org.owner_id, "churn", -3600)
                .await;
        let _seed_future =
            insert_notification_with_source(&db.pool, org.org_id, org.owner_id, "churn", 3600)
                .await;

        let registry = Arc::new(
            NotificationRegistry::new()
                .register(Arc::new(ChurningSource {
                    pool: db.pool.clone(),
                    offset_secs: 3600,
                }))
                .unwrap(),
        );
        let app = build_router_with(
            db.pool.clone(),
            auth_svc.clone(),
            Arc::new(PoolProbe {
                pool: db.pool.clone(),
            }),
            registry,
            Arc::new(CountingPublisher::new()),
        );

        let mut case = base_case(
            "mark all read churn exhaustion",
            "POST",
            "/v1/notifications/read-all".to_owned(),
        );
        case.cookie = Some(org.owner_cookie.clone());
        case.body = Some(json!({ "upToOccurredAt": cutoff }));
        let captured = execute_case(&app, &case).await;
        let mut failures = Vec::new();
        assert_pool_unavailable(&case, &captured, &mut failures);
        assert!(failures.is_empty(), "{failures:?}");

        let is_read: bool =
            sqlx::query_scalar("SELECT read_at IS NOT NULL FROM notifications WHERE id = $1")
                .bind(to_mark)
                .fetch_one(&db.pool)
                .await
                .expect("read state");
        assert!(
            !is_read,
            "3-attempt exhaustion must roll back and save nothing"
        );
    }

    db.finish().await;
}
