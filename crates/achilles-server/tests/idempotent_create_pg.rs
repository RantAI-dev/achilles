#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Idempotent `POST /v1/teams` and `POST /v1/calendar/events` through the
//! in-process router against PostgreSQL: replay, mismatch, invalid keys and
//! the pinned 403-before-400 ordering. Needs `--features pg-tests`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, WebConfig};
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
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::PgConnection;
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";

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

fn build_router_for_test(pool: sqlx::PgPool, auth_svc: Arc<AuthService>) -> Router {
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
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm));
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
    build_app_for_env(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
        ws,
        chat,
        notifications,
        AppEnv::Test,
        None,
    )
}

fn auth_service_for(pool: &sqlx::PgPool) -> Arc<AuthService> {
    Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ))
}

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

struct World {
    pool: sqlx::PgPool,
    org_id: Uuid,
    owner_id: Uuid,
    owner_cookie: String,
}

async fn owner_world(db_pool: &sqlx::PgPool, auth: &AuthService) -> World {
    let mut tx = db_pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        auth,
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
    World {
        pool: db_pool.clone(),
        org_id: session.me.organization.id,
        owner_id: session.me.user.id,
        owner_cookie: format!("achilles_session={}", session.token),
    }
}

async fn invite_cookie(
    pool: &sqlx::PgPool,
    auth: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
    role: OrgRole,
) -> String {
    let mut tx = pool.begin().await.unwrap();
    let prepared = auth
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: email.to_owned(),
                display_name: email.to_owned(),
                role,
                invited_by: Some(invited_by),
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let token = prepared.link.rsplit_once("/invite/").unwrap().1;
    let session = auth
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .unwrap();
    format!("achilles_session={}", session.token)
}

async fn request(
    app: &Router,
    cookie: &str,
    uri: &str,
    body: Value,
    idempotency_keys: &[&str],
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::COOKIE, cookie)
        .header(header::ORIGIN, WEB_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json");
    for key in idempotency_keys {
        builder = builder.header("idempotency-key", *key);
    }
    let res = app
        .clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let json: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    (status, json)
}

fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_default()
}

fn error_field(body: &Value, field: &str) -> bool {
    body["error"]["errors"]
        .as_array()
        .is_some_and(|errors| errors.iter().any(|e| e["field"] == field))
}

fn team_body(owner_id: Uuid, name: &str) -> Value {
    json!({
        "handle": "http-team",
        "name": name,
        "description": "",
        "leadId": owner_id.to_string(),
        "memberIds": [],
        "autoSpace": false,
    })
}

fn event_body(title: &str) -> Value {
    json!({
        "title": title,
        "layer": "personal",
        "kind": "event",
        "showAs": "busy",
        "visibility": "default",
        "startLocal": "2027-02-01T09:00:00",
        "timeZone": "Asia/Jakarta",
        "durationMinutes": 30,
    })
}

#[tokio::test]
async fn team_create_replays_over_http_and_mismatch_conflicts() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let world = owner_world(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), auth.clone());

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/teams",
        team_body(world.owner_id, "HTTP Team"),
        &["http-team-1"],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let team_id = body["id"].as_str().unwrap().to_owned();

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/teams",
        team_body(world.owner_id, "HTTP Team"),
        &["http-team-1"],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["id"].as_str(), Some(team_id.as_str()));

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/teams",
        team_body(world.owner_id, "Renamed"),
        &["http-team-1"],
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(error_code(&body), "conflict");

    let teams: i64 = sqlx::query_scalar("SELECT count(*) FROM teams WHERE org_id = $1")
        .bind(world.org_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(teams, 1);

    db.finish().await;
}

#[tokio::test]
async fn team_invalid_key_is_400_but_guest_and_member_get_403_first() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let world = owner_world(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), auth.clone());

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/teams",
        team_body(world.owner_id, "HTTP Team"),
        &["sys.bad"],
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error_code(&body), "invalid_request");
    assert!(error_field(&body, "Idempotency-Key"), "{body}");

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/teams",
        team_body(world.owner_id, "HTTP Team"),
        &["one", "two"],
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(error_field(&body, "Idempotency-Key"), "{body}");

    let guest_cookie = invite_cookie(
        &db.pool,
        &auth,
        world.org_id,
        world.owner_id,
        "guest@acme.test",
        OrgRole::Guest,
    )
    .await;
    let (status, body) = request(
        &app,
        &guest_cookie,
        "/v1/teams",
        team_body(world.owner_id, "HTTP Team"),
        &["sys.bad"],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(error_code(&body), "permission_denied");

    let member_cookie = invite_cookie(
        &db.pool,
        &auth,
        world.org_id,
        world.owner_id,
        "member@acme.test",
        OrgRole::Member,
    )
    .await;
    let (status, body) = request(
        &app,
        &member_cookie,
        "/v1/teams",
        team_body(world.owner_id, "HTTP Team"),
        &["sys.bad"],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(error_code(&body), "permission_denied");

    db.finish().await;
}

#[tokio::test]
async fn calendar_create_replays_over_http_and_mismatch_conflicts() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let world = owner_world(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), auth.clone());

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/calendar/events",
        event_body("HTTP Event"),
        &["http-evt-1"],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let event_id = body["id"].as_str().unwrap().to_owned();

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/calendar/events",
        event_body("HTTP Event"),
        &["http-evt-1"],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["id"].as_str(), Some(event_id.as_str()));

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/calendar/events",
        event_body("Renamed"),
        &["http-evt-1"],
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(error_code(&body), "conflict");

    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE org_id = $1")
        .bind(world.org_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(events, 1);

    db.finish().await;
}

#[tokio::test]
async fn calendar_guest_room_guard_answers_403_before_invalid_key_400() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let world = owner_world(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), auth.clone());

    let guest_cookie = invite_cookie(
        &db.pool,
        &auth,
        world.org_id,
        world.owner_id,
        "guest@acme.test",
        OrgRole::Guest,
    )
    .await;
    let mut guest_body = event_body("Guest Event");
    guest_body["roomId"] = json!(Uuid::now_v7().to_string());
    let (status, body) = request(
        &app,
        &guest_cookie,
        "/v1/calendar/events",
        guest_body,
        &["sys.bad"],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(error_code(&body), "permission_denied");

    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/calendar/events",
        event_body("Owner Event"),
        &["sys.bad"],
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error_code(&body), "invalid_request");
    assert!(error_field(&body, "Idempotency-Key"), "{body}");

    // A null title and an invalid key are reported together in one 400.
    let mut null_title = event_body("Owner Event");
    null_title["title"] = Value::Null;
    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/calendar/events",
        null_title,
        &["sys.bad"],
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(error_field(&body, "/title"), "{body}");
    assert!(error_field(&body, "Idempotency-Key"), "{body}");

    db.finish().await;
}

#[tokio::test]
async fn calendar_malformed_rrule_collects_with_title_error_over_http() {
    let db = pg::TestDb::new().await;
    let auth = auth_service_for(&db.pool);
    let world = owner_world(&db.pool, &auth).await;
    let app = build_router_for_test(db.pool.clone(), auth.clone());

    let mut broken = event_body("");
    broken["rrule"] = json!("freq=weekly");
    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/calendar/events",
        broken,
        &["http-evt-rrule"],
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error_code(&body), "invalid_request");
    assert!(error_field(&body, "/title"), "{body}");
    assert!(error_field(&body, "/rrule"), "{body}");

    let mut fixed = event_body("Fixed");
    fixed["rrule"] = json!("FREQ=WEEKLY;COUNT=3");
    let (status, body) = request(
        &app,
        &world.owner_cookie,
        "/v1/calendar/events",
        fixed,
        &["http-evt-rrule"],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    db.finish().await;
}
