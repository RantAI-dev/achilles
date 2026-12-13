#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! HTTP contract of a guest organizer and the meeting of their own event: `DELETE
//! /conference` follows the rule `PATCH { conference: null }` has, so a guest may take
//! the meeting off an event they organize; every other id and every other conference
//! request of a guest stays 403 and names nothing. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_calendar::{Caller, PgLinkedMeetingReader};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::AppEnv;
use achilles_core::config::WebConfig;
use achilles_core::meetings::ConferenceProvisioner;
use achilles_meetings::MeetingsConferenceProvisioner;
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
const SPLIT_MESSAGE: &str = "Guests cannot host the new meeting this change would start. \
     Change this event or all events instead.";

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
    ) -> achilles_notify::BoxFuture<'a, Result<Vec<bool>, achilles_notify::SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}

fn real_provisioner(pool: &PgPool) -> Arc<dyn ConferenceProvisioner> {
    Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    )
}

fn build_router_for_test(
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    conference_available: bool,
) -> Router {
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
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm))
        .with_conference(real_provisioner(&pool), conference_available);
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

async fn login(auth_svc: &AuthService, email: &str) -> String {
    let session = auth_svc.login(email, PASSWORD, &client()).await.unwrap();
    format!("achilles_session={}", session.token)
}

async fn set_role(pool: &PgPool, org_id: Uuid, user_id: Uuid, role: &str) {
    sqlx::query("UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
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

// ---- People: an organizer who becomes a guest, an attendee member, and a second guest. ----

struct People {
    org_id: Uuid,
    organizer: Caller,
    bee_id: Uuid,
    second_guest_id: Uuid,
    app: Router,
    app_no_media: Router,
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

async fn bootstrap_org(
    pool: &PgPool,
    auth_svc: &AuthService,
    org_id: Uuid,
    owner_id: Uuid,
    owner_email: &str,
    owner_name: &str,
) {
    let mut tx = pool.begin().await.unwrap();
    let invite = create_org_with_owner(
        &mut tx,
        auth_svc,
        OrgCreation::Bootstrap,
        org_id,
        "Acme",
        owner_id,
        owner_email,
        owner_name,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = invite.link.rsplit_once("/invite/").unwrap().1;
    auth_svc
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .unwrap();
}

async fn people(db: &TestDb, auth_svc: &Arc<AuthService>) -> People {
    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    bootstrap_org(
        &db.pool,
        auth_svc,
        org_id,
        owner_id,
        "owner@acme.test",
        "Owner",
    )
    .await;
    let (organizer_id, _c) = invite_member(
        &db.pool,
        auth_svc,
        org_id,
        owner_id,
        "organizer@acme.test",
        "Organizer",
    )
    .await;
    let (bee_id, _c) =
        invite_member(&db.pool, auth_svc, org_id, owner_id, "bee@acme.test", "Bee").await;
    let (second_guest_id, _c) = invite_member(
        &db.pool,
        auth_svc,
        org_id,
        owner_id,
        "second@acme.test",
        "Second",
    )
    .await;
    set_role(&db.pool, org_id, second_guest_id, "guest").await;
    People {
        org_id,
        organizer: Caller {
            user_id: organizer_id,
            org_id,
            role: OrgRole::Member,
            request_id: None,
        },
        bee_id,
        second_guest_id,
        app: build_router_for_test(db.pool.clone(), Arc::clone(auth_svc), true),
        app_no_media: build_router_for_test(db.pool.clone(), Arc::clone(auth_svc), false),
    }
}

fn event_service(pool: &PgPool) -> achilles_calendar::EventService {
    achilles_calendar::EventService::new(pool.clone()).with_conference(real_provisioner(pool))
}

fn timed_series(attendee_ids: Vec<String>) -> achilles_calendar::CreateEvent {
    achilles_calendar::CreateEvent {
        title: "Weekly sync".to_owned(),
        attendee_ids: Some(attendee_ids),
        is_all_day: Some(false),
        start_local: Some("2027-01-06T14:00:00".to_owned()),
        time_zone: Some("UTC".to_owned()),
        duration_minutes: Some(60),
        rrule: Some("FREQ=WEEKLY;COUNT=5".to_owned()),
        ..Default::default()
    }
}

/// A single timed event of `kind`, so refused-row tests need no rule and no attendees.
fn timed_single(title: &str, kind: &str, start: &str) -> achilles_calendar::CreateEvent {
    achilles_calendar::CreateEvent {
        title: title.to_owned(),
        kind: Some(kind.to_owned()),
        is_all_day: Some(false),
        start_local: Some(start.to_owned()),
        time_zone: Some("UTC".to_owned()),
        duration_minutes: Some(60),
        ..Default::default()
    }
}

/// A linked master and its meeting, plus one linked exception row from a `this` retitle.
async fn linked_series(p: &People, pool: &PgPool) -> (Uuid, Uuid) {
    let svc = event_service(pool);
    let master = svc
        .create(&p.organizer, timed_series(vec![p.bee_id.to_string()]))
        .await
        .unwrap();
    let linked = svc.add_conference(&p.organizer, master.id).await.unwrap();
    let meeting_id: Uuid = linked.conference.as_ref().unwrap()["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    svc.update(
        &p.organizer,
        master.id,
        achilles_calendar::UpdateEvent {
            edit_scope: Some("this".to_owned()),
            instance_start: Some("2027-01-13T14:00:00.000Z".to_owned()),
            title: Some(Some("Second occurrence".to_owned())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    (master.id, meeting_id)
}

async fn meeting_status(pool: &PgPool, meeting_id: Uuid) -> String {
    sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn rows_naming(pool: &PgPool, org_id: Uuid, meeting_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events \
         WHERE org_id = $1 AND conference->>'meetingId' = $2",
    )
    .bind(org_id)
    .bind(meeting_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn setup(db: &TestDb) -> (People, Arc<AuthService>) {
    let auth_svc = auth_service_for(&db.pool);
    let p = people(db, &auth_svc).await;
    (p, auth_svc)
}

/// Demotes the organizer to guest in the database and signs in fresh as the guest.
async fn demoted_organizer_cookie(p: &People, pool: &PgPool, auth_svc: &AuthService) -> String {
    set_role(pool, p.org_id, p.organizer.user_id, "guest").await;
    login(auth_svc, "organizer@acme.test").await
}

async fn expect_forbidden(res: axum::response::Response) {
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
}

#[tokio::test]
async fn guest_organizer_deletes_the_meeting_and_a_repeat_answers_204() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = setup(&db).await;
    let (master_id, meeting_id) = linked_series(&p, &db.pool).await;

    // A member who is not the organizer keeps the refusal.
    let bee_cookie = login(&auth_svc, "bee@acme.test").await;
    let res = request(
        &p.app,
        &bee_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{master_id}/conference"),
        None,
    )
    .await;
    expect_forbidden(res).await;
    assert_eq!(meeting_status(&db.pool, meeting_id).await, "idle");

    let guest_cookie = demoted_organizer_cookie(&p, &db.pool, &auth_svc).await;
    let res = request(
        &p.app,
        &guest_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{master_id}/conference"),
        None,
    )
    .await;
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    assert_eq!(meeting_status(&db.pool, meeting_id).await, "ended");
    assert_eq!(rows_naming(&db.pool, p.org_id, meeting_id).await, 0);

    let res = request(
        &p.app,
        &guest_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{master_id}/conference"),
        None,
    )
    .await;
    assert_eq!(
        res.status(),
        StatusCode::NO_CONTENT,
        "a repeat answers 204 again"
    );
    db.finish().await;
}

#[tokio::test]
async fn guest_delete_equals_patch_null_all() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = setup(&db).await;
    let (delete_master, delete_meeting) = linked_series(&p, &db.pool).await;
    let (patch_master, patch_meeting) = linked_series(&p, &db.pool).await;
    let guest_cookie = demoted_organizer_cookie(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{delete_master}/conference"),
        None,
    )
    .await;
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{patch_master}"),
        Some(json!({ "conference": null, "editScope": "all", "title": "Weekly sync v2" })),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);

    for (master, meeting) in [
        (delete_master, delete_meeting),
        (patch_master, patch_meeting),
    ] {
        assert_eq!(
            meeting_status(&db.pool, meeting).await,
            "ended",
            "meeting of {master}"
        );
        assert_eq!(
            rows_naming(&db.pool, p.org_id, meeting).await,
            0,
            "link of {master}"
        );
        let conf: Option<Value> = sqlx::query_scalar(
            "SELECT conference FROM calendar_events WHERE org_id = $1 AND id = $2",
        )
        .bind(p.org_id)
        .bind(master)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(conf, None);
    }
    db.finish().await;
}

#[tokio::test]
async fn guest_who_does_not_organize_gets_403_for_any_id_and_posts_stay_403() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = setup(&db).await;
    let svc = event_service(&db.pool);

    // The second guest is invited to one series and hidden from another, both organized
    // by the organizer; a third org holds an event of its own guest organizer.
    let invited = svc
        .create(
            &p.organizer,
            timed_series(vec![p.second_guest_id.to_string()]),
        )
        .await
        .unwrap();
    let hidden = svc
        .create(&p.organizer, timed_series(vec![]))
        .await
        .unwrap();
    let foreign_org = Uuid::now_v7();
    let foreign_owner = Uuid::now_v7();
    bootstrap_org(
        &db.pool,
        &auth_svc,
        foreign_org,
        foreign_owner,
        "owner2@acme.test",
        "Owner Two",
    )
    .await;
    let (foreign_id, _c) = invite_member(
        &db.pool,
        &auth_svc,
        foreign_org,
        foreign_owner,
        "foreign@acme.test",
        "Foreign",
    )
    .await;
    set_role(&db.pool, foreign_org, foreign_id, "guest").await;
    let foreign_guest = Caller {
        user_id: foreign_id,
        org_id: foreign_org,
        role: OrgRole::Guest,
        request_id: None,
    };
    let foreign = svc
        .create(
            &foreign_guest,
            achilles_calendar::CreateEvent {
                title: "Foreign sync".to_owned(),
                is_all_day: Some(false),
                start_local: Some("2027-01-06T14:00:00".to_owned()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let second_cookie = login(&auth_svc, "second@acme.test").await;
    for id in [
        invited.id.to_string(),
        hidden.id.to_string(),
        foreign.id.to_string(),
        Uuid::now_v7().to_string(),
        "not-a-uuid".to_owned(),
    ] {
        let res = request(
            &p.app,
            &second_cookie,
            "DELETE",
            &format!("/v1/calendar/events/{id}/conference"),
            None,
        )
        .await;
        expect_forbidden(res).await;
    }

    // Both POST routes stay 403 for a guest, even on an event the guest organizes.
    let own = svc
        .create(
            &Caller {
                user_id: p.second_guest_id,
                org_id: p.org_id,
                role: OrgRole::Guest,
                request_id: None,
            },
            timed_series(vec![]),
        )
        .await
        .unwrap();
    for uri in [
        format!("/v1/calendar/events/{}/conference", own.id),
        format!(
            "/v1/calendar/events/{}/conference/occurrence?instanceStart=2027-01-06T14:00:00.000Z",
            own.id
        ),
        format!("/v1/calendar/events/{}/conference", invited.id),
    ] {
        let res = request(&p.app, &second_cookie, "POST", &uri, None).await;
        expect_forbidden(res).await;
    }
    db.finish().await;
}

#[tokio::test]
async fn guest_who_organizes_an_event_in_another_org_keeps_its_meeting() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = setup(&db).await;
    let svc = event_service(&db.pool);

    // The second guest also belongs to another organization, where they are a member
    // organizing a linked series. From this organization they are a guest, and the
    // event id names nothing here.
    let foreign_org = Uuid::now_v7();
    let foreign_owner = Uuid::now_v7();
    bootstrap_org(
        &db.pool,
        &auth_svc,
        foreign_org,
        foreign_owner,
        "owner2@acme.test",
        "Owner Two",
    )
    .await;
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(foreign_org)
    .bind(p.second_guest_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let foreign_member = Caller {
        user_id: p.second_guest_id,
        org_id: foreign_org,
        role: OrgRole::Member,
        request_id: None,
    };
    let master = svc
        .create(&foreign_member, timed_series(vec![]))
        .await
        .unwrap();
    let linked = svc
        .add_conference(&foreign_member, master.id)
        .await
        .unwrap();
    let meeting_id: Uuid = linked.conference.as_ref().unwrap()["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    let second_cookie = login(&auth_svc, "second@acme.test").await;
    let res = request(
        &p.app,
        &second_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{}/conference", master.id),
        None,
    )
    .await;
    expect_forbidden(res).await;
    assert_eq!(meeting_status(&db.pool, meeting_id).await, "idle");
    assert_eq!(rows_naming(&db.pool, foreign_org, meeting_id).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn guest_organizer_delete_without_a_media_plane_answers_503() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = setup(&db).await;
    let (master_id, meeting_id) = linked_series(&p, &db.pool).await;
    let guest_cookie = demoted_organizer_cookie(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app_no_media,
        &guest_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{master_id}/conference"),
        None,
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "unavailable");
    assert_eq!(meeting_status(&db.pool, meeting_id).await, "idle");

    // A member gets the same 503; another guest keeps the plain 403.
    let bee_cookie = login(&auth_svc, "bee@acme.test").await;
    let res = request(
        &p.app_no_media,
        &bee_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{master_id}/conference"),
        None,
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "unavailable");

    let second_cookie = login(&auth_svc, "second@acme.test").await;
    let res = request(
        &p.app_no_media,
        &second_cookie,
        "DELETE",
        &format!("/v1/calendar/events/{master_id}/conference"),
        None,
    )
    .await;
    expect_forbidden(res).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_split_refusal_over_http_names_the_new_meeting() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = setup(&db).await;
    let (master_id, _meeting) = linked_series(&p, &db.pool).await;
    let guest_cookie = demoted_organizer_cookie(&p, &db.pool, &auth_svc).await;

    let res = request(
        &p.app,
        &guest_cookie,
        "PATCH",
        &format!("/v1/calendar/events/{master_id}"),
        Some(json!({
            "title": "Part two",
            "editScope": "following",
            "instanceStart": "2027-01-20T14:00:00.000Z",
        })),
    )
    .await;
    let (status, body) = error_body(res).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "permission_denied");
    assert_eq!(body["error"]["message"], SPLIT_MESSAGE);

    let res = request(
        &p.app,
        &guest_cookie,
        "GET",
        &format!("/v1/calendar/events/{master_id}"),
        None,
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(
        body["title"], "Weekly sync",
        "the refused split wrote nothing"
    );
    db.finish().await;
}

#[tokio::test]
async fn guest_organizer_delete_on_refused_rows_answers_like_a_member() {
    let db = TestDb::new().await;
    assert_eq!(
        db.run(&["migrate"]).status.code(),
        Some(0),
        "migrate failed"
    );
    let (p, auth_svc) = setup(&db).await;
    let svc = event_service(&db.pool);
    let (master_id, meeting_id) = linked_series(&p, &db.pool).await;
    // The `this` retitle of the linked series stores an exception row of its own id.
    let exception_id: Uuid =
        sqlx::query_scalar("SELECT id FROM calendar_events WHERE org_id = $1 AND series_id = $2")
            .bind(p.org_id)
            .bind(master_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let ooo = svc
        .create(
            &p.organizer,
            timed_single("Away", "ooo", "2027-02-10T14:00:00"),
        )
        .await
        .unwrap();
    let one_off = svc
        .create(
            &p.organizer,
            timed_single("One off", "event", "2027-02-11T14:00:00"),
        )
        .await
        .unwrap();
    svc.cancel(&p.organizer, one_off.id).await.unwrap();
    let guest_cookie = demoted_organizer_cookie(&p, &db.pool, &auth_svc).await;

    for (id, status, code) in [
        (exception_id, StatusCode::BAD_REQUEST, "invalid_request"),
        (ooo.id, StatusCode::BAD_REQUEST, "invalid_request"),
        (one_off.id, StatusCode::CONFLICT, "conflict"),
    ] {
        let res = request(
            &p.app,
            &guest_cookie,
            "DELETE",
            &format!("/v1/calendar/events/{}/conference", id),
            None,
        )
        .await;
        let (got, body) = error_body(res).await;
        assert_eq!(got, status, "status for {id}");
        assert_eq!(body["error"]["code"], code, "code for {id}");
    }
    assert_eq!(
        meeting_status(&db.pool, meeting_id).await,
        "idle",
        "a refused delete touches no meeting"
    );
    db.finish().await;
}
