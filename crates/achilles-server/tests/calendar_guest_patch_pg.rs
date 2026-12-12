#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! HTTP contract of guest calendar patches against a real PostgreSQL: a guest organizer
//! may repeat the room and attendees an event already has, while changing the room or
//! adding an attendee is refused, and unreadable requests keep the pinned guest ordering.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::AppEnv;
use achilles_core::config::WebConfig;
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
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";

struct TestDb {
    admin: PgPool,
    pool: PgPool,
    name: String,
}

impl TestDb {
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect(
            "TEST_DATABASE_URL must be set for the pg-tests feature; run scripts/check.sh --part contract",
        );
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("connect to TEST_DATABASE_URL");
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create the test database");
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect_with(
                PgConnectOptions::from_str(&url)
                    .expect("TEST_DATABASE_URL parses")
                    .database(&name),
            )
            .await
            .expect("connect to test db");
        Self { admin, pool, name }
    }

    fn run(&self, args: &[&str]) -> std::process::Output {
        std::process::Command::new(env!("CARGO_BIN_EXE_achilles-server"))
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", "/tmp")
            .env("DATABASE_URL", {
                let options = PgConnectOptions::from_str(
                    &std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL"),
                )
                .expect("TEST_DATABASE_URL parses");
                options.database(&self.name).to_url_lossy().to_string()
            })
            .env("ACHILLES_WEB_ORIGIN", WEB_ORIGIN)
            .env("ACHILLES_ENV", "development")
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .output()
            .expect("spawn achilles-server")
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
        sqlx::raw_sql(AssertSqlSafe(format!(
            "DROP DATABASE IF EXISTS \"{}\" WITH (FORCE)",
            self.name
        )))
        .execute(&admin)
        .await
        .expect("drop test db");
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
    ) -> achilles_realtime::BoxFuture<'a, Result<Vec<bool>, achilles_notify::SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}

fn build_router_for_test(pool: PgPool, auth_svc: Arc<AuthService>) -> Router {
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

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

/// Invites one member into the org and opens their session; returns the user id and cookie.
async fn invite_member(
    pool: &PgPool,
    auth_svc: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
    name: &str,
) -> (Uuid, String) {
    let mut tx = pool.begin().await.expect("begin invite tx");
    let prepared = auth_svc
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: email.to_owned(),
                display_name: name.to_owned(),
                role: OrgRole::Member,
                invited_by: Some(invited_by),
            },
        )
        .await
        .expect("prepare invite");
    tx.commit().await.expect("commit invite");
    let token = prepared.link.rsplit_once("/invite/").expect("link").1;
    let session = auth_svc
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .expect("accept invite");
    (
        prepared.user_id,
        format!("achilles_session={}", session.token),
    )
}

async fn request(
    app: &Router,
    cookie: &str,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> axum::response::Response {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::COOKIE, cookie)
        .header(header::ORIGIN, WEB_ORIGIN);
    let body = match body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    app.clone()
        .oneshot(builder.body(body).expect("build request"))
        .await
        .expect("oneshot")
}

async fn error_body(res: axum::response::Response) -> (StatusCode, Value) {
    let status = res.status();
    let json: Value = serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes())
        .expect("error envelope json");
    (status, json)
}
// ---- Guest PATCH: the service judges the edit, so unchanged values pass over HTTP. ----

struct GuestPatchPeople {
    org_id: Uuid,
    organizer: achilles_calendar::Caller,
    attendee_id: Uuid,
    other_id: Uuid,
    room_a: Uuid,
    room_b: Uuid,
    app: Router,
}

/// An org whose organizer booked `room_a` (with one attendee) as a member, then became a
/// guest; the last step (fresh guest login) runs per test after any member-only setup.
async fn guest_patch_people(db: &TestDb, auth_svc: &Arc<AuthService>) -> GuestPatchPeople {
    use achilles_calendar::{Caller, CreateRoom, RoomService};

    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let mut tx = db.pool.begin().await.unwrap();
    let owner_invite = create_org_with_owner(
        &mut tx,
        auth_svc,
        OrgCreation::Bootstrap,
        org_id,
        "Acme",
        owner_id,
        "owner@acme.test",
        "Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let owner_token = owner_invite.link.rsplit_once("/invite/").unwrap().1;
    auth_svc
        .accept_invite(owner_token, PASSWORD, None, &client())
        .await
        .unwrap();

    let (organizer_id, _cookie) = invite_member(
        &db.pool,
        auth_svc,
        org_id,
        owner_id,
        "organizer@acme.test",
        "Organizer",
    )
    .await;
    let (attendee_id, _cookie) = invite_member(
        &db.pool,
        auth_svc,
        org_id,
        owner_id,
        "attendee@acme.test",
        "Attendee",
    )
    .await;
    let (other_id, _cookie) = invite_member(
        &db.pool,
        auth_svc,
        org_id,
        owner_id,
        "other@acme.test",
        "Other",
    )
    .await;

    let owner = Caller {
        user_id: owner_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let make_room = |name: &str| CreateRoom {
        name: name.to_owned(),
        floor: None,
        capacity: 8,
        equipment: None,
        color: None,
        is_approval_required: None,
        notes: None,
    };
    let room_a = RoomService::new(db.pool.clone())
        .create(&owner, make_room("Room A"))
        .await
        .unwrap()
        .id;
    let room_b = RoomService::new(db.pool.clone())
        .create(&owner, make_room("Room B"))
        .await
        .unwrap()
        .id;
    let organizer = Caller {
        user_id: organizer_id,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    };
    GuestPatchPeople {
        org_id,
        organizer,
        attendee_id,
        other_id,
        room_a,
        room_b,
        app: build_router_for_test(db.pool.clone(), Arc::clone(auth_svc)),
    }
}

fn auth_service_for(pool: &PgPool) -> Arc<AuthService> {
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

async fn booked_single_event(p: &GuestPatchPeople, pool: &PgPool) -> Uuid {
    use achilles_calendar::{CreateEvent, EventService};

    EventService::new(pool.clone())
        .create(
            &p.organizer,
            CreateEvent {
                title: "Booked standup".to_owned(),
                room_id: Some(p.room_a.to_string()),
                attendee_ids: Some(vec![p.attendee_id.to_string()]),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id
}

async fn roomless_single_event(p: &GuestPatchPeople, pool: &PgPool) -> Uuid {
    use achilles_calendar::{CreateEvent, EventService};

    EventService::new(pool.clone())
        .create(
            &p.organizer,
            CreateEvent {
                title: "Solo standup".to_owned(),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id
}

/// Demotes the organizer to guest in the database and signs in fresh as the guest.
async fn demote_and_sign_in(p: &GuestPatchPeople, pool: &PgPool, auth_svc: &AuthService) -> String {
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(p.org_id)
        .bind(p.organizer.user_id)
        .execute(pool)
        .await
        .unwrap();
    let session = auth_svc
        .login("organizer@acme.test", PASSWORD, &client())
        .await
        .unwrap();
    format!("achilles_session={}", session.token)
}

async fn blocked_audit_count(pool: &PgPool, org_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked'",
    )
    .bind(org_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn slot_snapshot(pool: &PgPool, org_id: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT concat_ws('|', room_id::text, lower(slot)::text, upper(slot)::text) \
         FROM room_bookings WHERE org_id = $1 ORDER BY room_id, lower(slot)",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn ok_json(res: axum::response::Response) -> Value {
    assert_eq!(res.status(), StatusCode::OK);
    serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).expect("ok json")
}

async fn guest_patch_setup(db: &TestDb) -> (GuestPatchPeople, Arc<AuthService>) {
    let auth_svc = auth_service_for(&db.pool);
    let people = guest_patch_people(db, &auth_svc).await;
    (people, auth_svc)
}

#[tokio::test]
async fn guest_patch_repeating_the_room_and_attendees_keeps_the_booking() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = booked_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;
    let slots_before = slot_snapshot(&db.pool, p.org_id).await;
    assert_eq!(slots_before.len(), 1);

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({
            "title": "Retitled over HTTP",
            "roomId": p.room_a.to_string(),
            "attendeeIds": [p.attendee_id.to_string()],
        })),
    )
    .await;
    let body = ok_json(res).await;
    assert_eq!(body["title"], "Retitled over HTTP");
    assert_eq!(body["roomId"], p.room_a.to_string());
    assert_eq!(slot_snapshot(&db.pool, p.org_id).await, slots_before);
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn guest_patch_changing_the_room_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = booked_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;
    let slots_before = slot_snapshot(&db.pool, p.org_id).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({ "roomId": p.room_b.to_string() })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 1);
    assert_eq!(slot_snapshot(&db.pool, p.org_id).await, slots_before);
    let res = request(
        &p.app,
        &guest_cookie,
        "GET",
        &format!("/v1/calendar/events/{event_id}"),
        None,
    )
    .await;
    let current = ok_json(res).await;
    assert_eq!(current["roomId"], p.room_a.to_string());
    assert_eq!(current["title"], "Booked standup");
    db.finish().await;
}

#[tokio::test]
async fn guest_patch_repeating_the_attendee_list_succeeds() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = booked_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({
            "title": "Same people",
            "attendeeIds": [p.attendee_id.to_string()],
        })),
    )
    .await;
    let body = ok_json(res).await;
    assert_eq!(body["title"], "Same people");
    let attendees: Vec<&str> = body["attendees"]
        .as_array()
        .expect("attendees array")
        .iter()
        .filter_map(|a| a["userId"].as_str())
        .collect();
    assert!(attendees.contains(&p.attendee_id.to_string().as_str()));
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn guest_patch_adding_an_attendee_is_refused_without_an_audit() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = booked_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({
            "attendeeIds": [p.attendee_id.to_string(), p.other_id.to_string()],
        })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn guest_series_rebuild_over_http_is_refused_and_audited_once() {
    use achilles_calendar::{CreateEvent, EventService, UpdateEvent};

    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let master = EventService::new(db.pool.clone())
        .create(
            &p.organizer,
            CreateEvent {
                title: "Booked standup".to_owned(),
                room_id: Some(p.room_a.to_string()),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=WEEKLY;COUNT=6".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id;
    // As a member, move the second occurrence; a guest `all` edit would book it again.
    EventService::new(db.pool.clone())
        .update(
            &p.organizer,
            master,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some("2027-01-11T03:00:00.000Z".to_owned()),
                start_local: Some(Some("2027-01-11T14:00:00".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{master}"),
        Some(json!({ "editScope": "all", "title": "Retitled all" })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 1);
    db.finish().await;
}

/// The pinned ordering: an unreadable path id or body still gets the guest 403 (audited for
/// a room) before the 400, while a well-formed patch is judged by the service above.
#[tokio::test]
async fn guest_patch_guard_ordering_is_kept_for_unreadable_requests() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = booked_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        "/v1/calendar/events/%FF",
        Some(json!({ "roomId": p.room_a.to_string() })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 1);

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({ "editScope": 7, "layer": "rooms" })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 2);
    db.finish().await;
}

/// The booking part is judged before validation: a readable body with another invalid
/// field that also names a new room answers 403 with one audit row, as on main. The same
/// invalid field without a booking request stays 400 with no audit row.
#[tokio::test]
async fn guest_patch_with_invalid_field_and_new_room_answers_403_with_audit() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = booked_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({ "title": "", "roomId": p.room_b.to_string() })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 1);
    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({ "title": "" })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["code"], "invalid_request");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 1);
    let res = request(
        &p.app,
        &guest_cookie,
        "GET",
        &format!("/v1/calendar/events/{event_id}"),
        None,
    )
    .await;
    let current = ok_json(res).await;
    assert_eq!(current["title"], "Booked standup");
    assert_eq!(current["roomId"], p.room_a.to_string());
    db.finish().await;
}

/// The contract case: moving a roomless event onto the rooms layer is a booking refusal
/// (403, one audit row), even though validation would reject the layer without a room.
#[tokio::test]
async fn guest_patch_rooms_layer_without_a_room_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = roomless_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({ "layer": "rooms" })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 1);
    let res = request(
        &p.app,
        &guest_cookie,
        "GET",
        &format!("/v1/calendar/events/{event_id}"),
        None,
    )
    .await;
    let current = ok_json(res).await;
    assert_eq!(current["layer"], "personal");
    assert_eq!(current["roomId"], Value::Null);
    db.finish().await;
}

/// As on main and on POST in the contract: a malformed room id in a readable patch body
/// is still a booking attempt (403, one audit row), judged before validation reads it.
#[tokio::test]
async fn guest_patch_malformed_room_id_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = guest_patch_setup(&db).await;
    let event_id = roomless_single_event(&p, &db.pool).await;
    let guest_cookie = demote_and_sign_in(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{event_id}"),
        Some(json!({ "roomId": "not-a-uuid" })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(blocked_audit_count(&db.pool, p.org_id).await, 1);
    db.finish().await;
}
