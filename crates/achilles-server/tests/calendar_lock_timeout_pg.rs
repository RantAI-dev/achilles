#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
#![allow(
    dead_code,
    reason = "the shared support module serves both lock-timeout tests"
)]
#![allow(
    clippy::too_many_arguments,
    reason = "the case builder mirrors the shared Case fields"
)]
//! PostgreSQL acceptance tests for calendar and meeting request lock waits: each
//! request blocked on a row another transaction holds answers 503 `unavailable`
//! with `Retry-After: 5` and leaves its target row unchanged; once the blocker
//! ends, the same requests succeed. Every path has its own organization, so no
//! request waits on another path's rows. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.

#[path = "request_lock_timeout_pg/support.rs"]
mod support;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_calendar::{
    Caller as CalendarCaller, CreateEvent, CreateRoom, EventService, PgLinkedMeetingReader,
    RoomService, UpdateEvent,
};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::meetings::{ConferenceProvisioner, ProvisionConferenceRequest};
use achilles_meetings::calls::{CallService, register_call_card};
use achilles_meetings::livekit::NoopMediaPlane;
use achilles_meetings::{
    Caller as MeetingCaller, CreateMeetingInput, MediaPlane, MeetingService,
    MeetingsConferenceProvisioner, PgMeetingOpenCheck,
};
use achilles_message::CardRegistry;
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
    AppState, AuthState, CAPABILITIES, CallsState, ChatState, LiveKitWebhookState, MeetingsState,
    NotificationsState, OrgState, ProbeError, ReadinessProbe, WsState, build_app_with_meetings,
};
use axum::Router;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::Notify;
use tokio::sync::oneshot;
use uuid::Uuid;

use support::{
    Captured, Case, SharedDb, WEB_ORIGIN, auth_service_for, execute_case, invite_member, make_org,
    probe_text, terminate_lock_waiters,
};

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

/// The real router as `main` builds it, with a no-op media plane in place of LiveKit: the
/// calendar is bound to the real provisioner, and meeting and call routes have a media plane.
fn build_router(pool: PgPool, auth_svc: Arc<achilles_auth::AuthService>) -> Router {
    let media: Arc<dyn MediaPlane> = Arc::new(NoopMediaPlane::new(None));
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let mut capabilities: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
    capabilities.push("meetings".to_owned());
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
    let meetings = MeetingsState::new(
        auth.clone(),
        pool.clone(),
        Arc::clone(&perm),
        Some(media.clone()),
        "ws://127.0.0.1:7880",
    )
    .with_web_origin(WEB_ORIGIN);
    let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm))
        .with_conference(meetings.conference_provisioner(), true)
        .with_meeting_open_check(meetings.meeting_open_check());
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
    let mut cards = CardRegistry::with_builtins();
    register_call_card(&mut cards).unwrap();
    let calls = CallsState::new(
        auth.clone(),
        Arc::new(CallService::new(
            pool.clone(),
            Arc::clone(&perm),
            Some(media.clone()),
            Arc::new(Notify::new()),
            Arc::new(cards),
        )),
        Some(media.clone()),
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
        AppEnv::Test,
        None,
    )
}

fn calendar_caller(org_id: Uuid, user_id: Uuid, role: OrgRole) -> CalendarCaller {
    CalendarCaller {
        user_id,
        org_id,
        role,
        request_id: None,
    }
}

fn meeting_caller(org_id: Uuid, user_id: Uuid, role: OrgRole) -> MeetingCaller {
    MeetingCaller {
        user_id,
        org_id,
        role,
        request_id: None,
    }
}

/// The bound calendar service the router's handlers use, for direct setup writes.
fn event_service(pool: &PgPool) -> EventService {
    let provisioner: Arc<dyn ConferenceProvisioner> = Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    );
    EventService::new(pool.clone())
        .with_conference(provisioner)
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()))
}

fn meeting_service(pool: &PgPool) -> MeetingService {
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let media: Arc<dyn MediaPlane> = Arc::new(NoopMediaPlane::new(None));
    MeetingService::new(pool.clone(), perm, Some(media), "ws://127.0.0.1:7880")
}

async fn make_event(
    svc: &EventService,
    caller: &CalendarCaller,
    title: &str,
    attendee: Option<Uuid>,
) -> Uuid {
    svc.create(
        caller,
        CreateEvent {
            title: title.to_owned(),
            attendee_ids: Some(attendee.map(|id| vec![id.to_string()]).unwrap_or_default()),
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

async fn make_meeting(
    svc: &MeetingService,
    caller: &MeetingCaller,
    kind: &str,
    title: &str,
    participant: Uuid,
    lobby: bool,
) -> Uuid {
    svc.create_meeting(
        caller,
        CreateMeetingInput {
            kind: kind.to_owned(),
            title: title.to_owned(),
            participant_ids: vec![participant.to_string()],
            is_lobby_enabled: lobby,
        },
    )
    .await
    .unwrap()
    .meeting
    .id
}

/// One direct-message conversation with its counter row and member tuples.
async fn make_dm(pool: &PgPool, org_id: Uuid, u1: Uuid, u2: Uuid) -> Uuid {
    let conv_id = Uuid::now_v7();
    let (a, b) = if u1 < u2 { (u1, u2) } else { (u2, u1) };
    let dm_key = format!("org:{org_id}:{a}:{b}");
    sqlx::query(
        "INSERT INTO conversations (id, org_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(conv_id)
    .bind(org_id)
    .bind(dm_key)
    .bind(u1)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO chat_channel_counters (conversation_id) VALUES ($1)")
        .bind(conv_id)
        .execute(pool)
        .await
        .unwrap();
    for uid in [u1, u2] {
        sqlx::query(
            "INSERT INTO conversation_members (id, conversation_id, org_id, user_id) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(conv_id)
        .bind(org_id)
        .bind(uid)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, 'conversation', $3, 'member', 'user', $4)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(conv_id)
        .bind(uid)
        .execute(pool)
        .await
        .unwrap();
    }
    conv_id
}

fn case(
    name: &'static str,
    method: &'static str,
    uri: String,
    cookie: String,
    body: Option<Value>,
    expect_status: u16,
    locks: Vec<String>,
    probes: Vec<(String, String)>,
) -> Case {
    Case {
        name,
        method,
        uri,
        cookie: Some(cookie),
        body,
        headers: Vec::new(),
        expect_status,
        locks,
        probes,
    }
}

/// Audit rows except the meeting permission grants (see the blocked test).
const AUDIT_ROWS: &str = "SELECT count(*)::text FROM audit_logs \
    WHERE NOT (action = 'permission.granted' AND object_type = 'meeting')";

/// Checks one 503 answer: status, `Retry-After`, the error envelope and the absence of internal text.
fn assert_unavailable(case: &Case, captured: &Captured, failures: &mut Vec<String>) {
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
            match error.get("requestId").and_then(Value::as_str) {
                Some(request_id) if !request_id.is_empty() => {
                    if captured.request_id.as_deref() != Some(request_id) {
                        failures.push(format!(
                            "{name}: requestId {request_id:?} differs from header {:?}",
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
    for forbidden in ["lock", "canceling", "SQL"] {
        if captured.body.contains(forbidden) {
            failures.push(format!(
                "{name}: body contains internal text {forbidden:?}: {}",
                captured.body
            ));
        }
    }
}

async fn case_probes(db: &SharedDb, case: &Case) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (label, sql) in &case.probes {
        out.push((
            format!("{}: {label}", case.name),
            probe_text(&db.pool, sql).await,
        ));
    }
    out
}

/// Sets up one organization per path and the request each path must answer 503 for. The
/// add-conference paths provision before they wait, so their probes watch the event row: a
/// provisioned meeting with no stored link is the expected state, never a stored link.
async fn build_cases(db: &SharedDb, auth_svc: &achilles_auth::AuthService) -> Vec<Case> {
    let events = event_service(&db.pool);
    let meetings = meeting_service(&db.pool);
    let provisioner: Arc<dyn ConferenceProvisioner> = Arc::new(
        MeetingsConferenceProvisioner::new(db.pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    );
    let mut cases: Vec<Case> = Vec::new();

    // Edit an event: the event row is locked.
    {
        let org = make_org(db, auth_svc, "cal-edit").await;
        let (att_id, _c) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "cal-edit-att@acme.test",
            "Attendee",
        )
        .await;
        let owner = calendar_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let event_id = make_event(&events, &owner, "Edit me", Some(att_id)).await;
        cases.push(case(
            "edit event (event row locked)",
            "PATCH",
            format!("/v1/calendar/events/{event_id}"),
            org.owner_cookie.clone(),
            Some(json!({ "title": "Blocked edit" })),
            200,
            vec![format!(
                "SELECT id FROM calendar_events WHERE id = '{event_id}' FOR UPDATE"
            )],
            vec![(
                "title".to_owned(),
                format!("SELECT title FROM calendar_events WHERE id = '{event_id}'"),
            )],
        ));
    }

    // Create an event in a room: the room row is locked.
    {
        let org = make_org(db, auth_svc, "cal-room").await;
        let owner = calendar_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let room_id = RoomService::new(db.pool.clone())
            .create(
                &owner,
                CreateRoom {
                    name: "Blocked room".to_owned(),
                    floor: None,
                    capacity: 4,
                    equipment: None,
                    color: None,
                    is_approval_required: None,
                    notes: None,
                },
            )
            .await
            .unwrap()
            .id;
        cases.push(case(
            "create event in room (room row locked)",
            "POST",
            "/v1/calendar/events".to_owned(),
            org.owner_cookie.clone(),
            Some(json!({
                "title": "Room blocked",
                "roomId": room_id.to_string(),
                "isAllDay": false,
                "startLocal": "2027-01-05T10:00:00",
                "timeZone": "Asia/Jakarta",
                "durationMinutes": 60,
            })),
            201,
            vec![format!(
                "SELECT id FROM meeting_rooms WHERE id = '{room_id}' FOR UPDATE"
            )],
            vec![(
                "event count".to_owned(),
                format!(
                    "SELECT count(*)::text FROM calendar_events WHERE org_id = '{}'",
                    org.org_id
                ),
            )],
        ));
    }

    // Answer an invitation: the event row is locked.
    {
        let org = make_org(db, auth_svc, "cal-rsvp").await;
        let (att_id, att_cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "cal-rsvp-att@acme.test",
            "Attendee",
        )
        .await;
        let owner = calendar_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let event_id = make_event(&events, &owner, "Answer me", Some(att_id)).await;
        cases.push(case(
            "answer invitation (event row locked)",
            "POST",
            format!("/v1/calendar/events/{event_id}/rsvp"),
            att_cookie,
            Some(json!({ "rsvp": "accepted" })),
            200,
            vec![format!(
                "SELECT id FROM calendar_events WHERE id = '{event_id}' FOR UPDATE"
            )],
            vec![(
                "rsvp".to_owned(),
                format!(
                    "SELECT rsvp FROM calendar_event_attendees \
                     WHERE event_id = '{event_id}' AND user_id = '{att_id}'"
                ),
            )],
        ));
    }

    // Add a conference: the event row is locked after the provision.
    {
        let org = make_org(db, auth_svc, "cal-addconf").await;
        let owner = calendar_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let event_id = make_event(&events, &owner, "Add link", None).await;
        cases.push(case(
            "add conference (event row locked)",
            "POST",
            format!("/v1/calendar/events/{event_id}/conference"),
            org.owner_cookie.clone(),
            None,
            200,
            vec![format!(
                "SELECT id FROM calendar_events WHERE id = '{event_id}' FOR UPDATE"
            )],
            vec![(
                "conference is null".to_owned(),
                format!(
                    "SELECT (conference IS NULL)::text FROM calendar_events WHERE id = '{event_id}'"
                ),
            )],
        ));
    }

    // Add a conference whose meeting already exists: the meetings row is
    // locked, so the wait is inside the provision.
    {
        let org = make_org(db, auth_svc, "cal-addconf2").await;
        let owner = calendar_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let event_id = make_event(&events, &owner, "Link exists", None).await;
        let link = provisioner
            .provision(ProvisionConferenceRequest {
                org_id: org.org_id,
                host_user_id: org.owner_id,
                calendar_event_id: event_id,
                title: "Link exists".to_owned(),
                attendee_user_ids: Vec::new(),
            })
            .await
            .unwrap();
        cases.push(case(
            "add conference with existing meeting (meetings row locked)",
            "POST",
            format!("/v1/calendar/events/{event_id}/conference"),
            org.owner_cookie.clone(),
            None,
            200,
            vec![format!(
                "SELECT id FROM meetings WHERE id = '{}' FOR UPDATE",
                link.meeting_id
            )],
            vec![(
                "conference is null".to_owned(),
                format!(
                    "SELECT (conference IS NULL)::text FROM calendar_events WHERE id = '{event_id}'"
                ),
            )],
        ));
    }

    // Remove a conference: the event row is locked.
    {
        let org = make_org(db, auth_svc, "cal-delconf").await;
        let owner = calendar_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let event_id = make_event(&events, &owner, "Remove link", None).await;
        events.add_conference(&owner, event_id).await.unwrap();
        cases.push(case(
            "remove conference (event row locked)",
            "DELETE",
            format!("/v1/calendar/events/{event_id}/conference"),
            org.owner_cookie.clone(),
            None,
            204,
            vec![format!(
                "SELECT id FROM calendar_events WHERE id = '{event_id}' FOR UPDATE"
            )],
            vec![(
                "conference is set".to_owned(),
                format!(
                    "SELECT (conference IS NOT NULL)::text FROM calendar_events WHERE id = '{event_id}'"
                ),
            )],
        ));
    }

    // Join a meeting: the meetings row is locked.
    {
        let org = make_org(db, auth_svc, "cal-join").await;
        let (member_id, member_cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "cal-join-m@acme.test",
            "Member",
        )
        .await;
        let host = meeting_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let meeting_id = make_meeting(
            &meetings,
            &host,
            "instant",
            "Join blocked",
            member_id,
            false,
        )
        .await;
        cases.push(case(
            "join meeting (meetings row locked)",
            "POST",
            format!("/v1/meetings/{meeting_id}/join"),
            member_cookie,
            None,
            200,
            vec![format!(
                "SELECT id FROM meetings WHERE id = '{meeting_id}' FOR UPDATE"
            )],
            vec![(
                "status".to_owned(),
                format!("SELECT status FROM meetings WHERE id = '{meeting_id}'"),
            )],
        ));
    }

    // Admit from the lobby: the meetings row is locked.
    {
        let org = make_org(db, auth_svc, "cal-admit").await;
        let (member_id, _c) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "cal-admit-m@acme.test",
            "Member",
        )
        .await;
        let host = meeting_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let meeting_id =
            make_meeting(&meetings, &host, "scheduled", "Lobby", member_id, true).await;
        cases.push(case(
            "admit from lobby (meetings row locked)",
            "POST",
            format!("/v1/meetings/{meeting_id}/participants/{member_id}/admit"),
            org.owner_cookie.clone(),
            None,
            200,
            vec![format!(
                "SELECT id FROM meetings WHERE id = '{meeting_id}' FOR UPDATE"
            )],
            vec![(
                "admission".to_owned(),
                format!(
                    "SELECT admission_state FROM meeting_participants \
                     WHERE meeting_id = '{meeting_id}' AND user_id = '{member_id}'"
                ),
            )],
        ));
    }

    // End a meeting: the meetings row is locked.
    {
        let org = make_org(db, auth_svc, "cal-end").await;
        let (member_id, _c) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "cal-end-m@acme.test",
            "Member",
        )
        .await;
        let host = meeting_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let meeting_id =
            make_meeting(&meetings, &host, "instant", "End blocked", member_id, false).await;
        cases.push(case(
            "end meeting (meetings row locked)",
            "POST",
            format!("/v1/meetings/{meeting_id}/end"),
            org.owner_cookie.clone(),
            None,
            200,
            vec![format!(
                "SELECT id FROM meetings WHERE id = '{meeting_id}' FOR UPDATE"
            )],
            vec![(
                "status".to_owned(),
                format!("SELECT status FROM meetings WHERE id = '{meeting_id}'"),
            )],
        ));
    }

    // Start a call: the conversation counter row is locked.
    {
        let org = make_org(db, auth_svc, "cal-call").await;
        let (member_id, _c) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "cal-call-m@acme.test",
            "Member",
        )
        .await;
        let conv_id = make_dm(&db.pool, org.org_id, org.owner_id, member_id).await;
        cases.push(case(
            "start call (counter row locked)",
            "POST",
            "/v1/calls".to_owned(),
            org.owner_cookie.clone(),
            Some(json!({
                "conversationId": conv_id.to_string(),
                "mediaKind": "audio",
                "clientId": Uuid::now_v7().to_string(),
            })),
            201,
            vec![format!(
                "SELECT conversation_id FROM chat_channel_counters \
                 WHERE conversation_id = '{conv_id}' FOR UPDATE"
            )],
            vec![(
                "call count".to_owned(),
                format!(
                    "SELECT count(*)::text FROM calls WHERE org_id = '{}'",
                    org.org_id
                ),
            )],
        ));
    }

    // Add a conference to another occurrence: the stored exception row of a
    // different occurrence is locked. The lock-free first read must not wait
    // on it; the locked store then answers 503 inside begin_request.
    {
        let org = make_org(db, auth_svc, "cal-occconf").await;
        let owner = calendar_caller(org.org_id, org.owner_id, OrgRole::Owner);
        let master = events
            .create(
                &owner,
                CreateEvent {
                    title: "Weekly blocked exception".to_owned(),
                    attendee_ids: Some(Vec::new()),
                    is_all_day: Some(false),
                    start_local: Some("2027-01-06T14:00:00".to_owned()),
                    time_zone: Some("UTC".to_owned()),
                    duration_minutes: Some(60),
                    rrule: Some("FREQ=WEEKLY;COUNT=5".to_owned()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let exception = events
            .update(
                &owner,
                master.id,
                UpdateEvent {
                    title: Some(Some("Stored exception".to_owned())),
                    edit_scope: Some("this".to_owned()),
                    instance_start: Some("2027-01-13T14:00:00.000Z".to_owned()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        cases.push(case(
            "add occurrence conference (stored exception row locked)",
            "POST",
            format!(
                "/v1/calendar/events/{}/conference/occurrence?instanceStart=2027-01-20T14%3A00%3A00.000Z",
                master.id
            ),
            org.owner_cookie.clone(),
            None,
            200,
            vec![format!(
                "SELECT id FROM calendar_events WHERE id = '{}' FOR UPDATE",
                exception.id
            )],
            vec![
                (
                    "exception conference is null".to_owned(),
                    format!(
                        "SELECT (conference IS NULL)::text FROM calendar_events WHERE id = '{}'",
                        exception.id
                    ),
                ),
                (
                    "series event rows".to_owned(),
                    format!(
                        "SELECT count(*)::text FROM calendar_events WHERE id = '{0}' OR series_id = '{0}'",
                        master.id
                    ),
                ),
            ],
        ));
    }

    cases
}

#[tokio::test]
async fn blocked_calendar_requests_answer_503_unavailable_and_write_nothing() {
    let db = SharedDb::new(32).await;
    let auth_svc = auth_service_for(&db.pool);
    let app: Router = build_router(db.pool.clone(), auth_svc.clone());
    let cases = build_cases(&db, &auth_svc).await;

    // Fresh sessions keep the authenticate touch out of its throttle window, so no request
    // waits on its session row instead of its own target row.
    sqlx::query("UPDATE sessions SET last_seen_at = now()")
        .execute(&db.pool)
        .await
        .expect("refresh sessions");

    let mut failures: Vec<String> = Vec::new();
    let mut before_probes: Vec<(String, String)> = Vec::new();
    for case in &cases {
        before_probes.extend(case_probes(&db, case).await);
    }
    // scheduled_jobs, outbox_events and the meeting's permission grants are not compared: the
    // add-conference path commits its meeting with those rows before it waits, by design.
    before_probes.push((
        "audit_logs rows".to_owned(),
        probe_text(&db.pool, AUDIT_ROWS).await,
    ));

    // One blocker transaction on its own connection holds every case's first lock until all
    // requests have answered; no sleep orders these steps.
    let mut blocker = db.pool.acquire().await.expect("acquire blocker connection");
    sqlx::raw_sql(AssertSqlSafe("BEGIN".to_owned()))
        .execute(&mut *blocker)
        .await
        .expect("begin blocker");
    for case in &cases {
        for lock in &case.locks {
            sqlx::raw_sql(AssertSqlSafe(lock.clone()))
                .execute(&mut *blocker)
                .await
                .unwrap_or_else(|err| panic!("blocker lock for {} failed: {err}", case.name));
        }
    }

    let mut handles = Vec::new();
    let mut receivers = Vec::new();
    for case in &cases {
        let (tx, rx) = oneshot::channel::<Captured>();
        receivers.push(rx);
        let app = app.clone();
        let case = case.clone();
        handles.push(tokio::spawn(async move {
            let captured = execute_case(&app, &case).await;
            let _ = tx.send(captured);
        }));
    }

    // One 20 s limit covers every path. The loop takes the answers in order; a path it did not
    // reach is read with `try_recv`, and a path that never answered fails by name.
    let mut answers: Vec<Option<Captured>> = (0..cases.len()).map(|_| None).collect();
    let _limit = tokio::time::timeout(Duration::from_secs(20), async {
        for (slot, rx) in answers.iter_mut().zip(receivers.iter_mut()) {
            if let Ok(captured) = rx.await {
                *slot = Some(captured);
            }
        }
    })
    .await;
    for ((case, slot), (rx, handle)) in cases
        .iter()
        .zip(answers.iter_mut())
        .zip(receivers.iter_mut().zip(&handles))
    {
        if slot.is_none() {
            *slot = rx.try_recv().ok();
        }
        if slot.is_none() {
            failures.push(format!("{}: no answer within 20s while blocked", case.name));
            handle.abort();
        }
    }
    if answers.iter().any(Option::is_none) {
        terminate_lock_waiters(&db.pool).await;
    }

    sqlx::raw_sql(AssertSqlSafe("COMMIT".to_owned()))
        .execute(&mut *blocker)
        .await
        .expect("end blocker");
    drop(blocker);

    for (case, captured) in cases.iter().zip(answers.iter()) {
        if let Some(captured) = captured {
            assert_unavailable(case, captured, &mut failures);
        }
    }

    let mut after_probes: Vec<(String, String)> = Vec::new();
    for case in &cases {
        after_probes.extend(case_probes(&db, case).await);
    }
    after_probes.push((
        "audit_logs rows".to_owned(),
        probe_text(&db.pool, AUDIT_ROWS).await,
    ));
    if after_probes != before_probes {
        failures.push(format!(
            "target rows changed while blocked: before {before_probes:?}, after {after_probes:?}"
        ));
    }

    // With the blocker gone, the same requests succeed with their normal statuses.
    for case in &cases {
        let captured = execute_case(&app, case).await;
        if captured.status.as_u16() != case.expect_status {
            failures.push(format!(
                "{}: after blocker status {} (expected {}), body: {}",
                case.name, captured.status, case.expect_status, captured.body
            ));
        }
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "calendar lock-timeout failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}
