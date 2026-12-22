#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Deleting a team ends the meetings of its calendar events: the delete
//! writes one durable notice per affected meeting in its own transaction,
//! an idle meeting ends when the job runner runs the notice, a live call
//! runs on and ends for good when it closes, and a rolled-back delete
//! writes nothing. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_calendar::reminders::KIND_CALENDAR_REMINDER;
use achilles_calendar::{
    Caller, ContactsError, CreateEvent, EventService, PgConferenceSeries, PgLinkedMeetingReader,
    PgTeamEventsRemoval, UpdateEvent,
};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_contacts::teams::{CreateTeam, TeamService};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{BoxFuture, ConferenceProvisioner, KIND_CALENDAR_NOTICE};
use achilles_core::team_events::{TeamEventsError, TeamEventsRemoval};
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::{
    EndReason, JoinGrant, JoinToken, MediaError, MediaPlane, MeetingError, MeetingService,
    MeetingsConferenceProvisioner, PgMeetingOpenCheck, RoomConfig,
    register_calendar_notice_handler,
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
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use pg::TestDb;

#[path = "team_delete_meetings_pg/cancelled.rs"]
mod cancelled;
#[path = "team_delete_meetings_pg/detach_retry.rs"]
mod detach_retry;
#[path = "team_delete_meetings_pg/event_fk_race.rs"]
mod event_fk_race;
#[path = "team_delete_meetings_pg/failover.rs"]
mod failover;
#[path = "team_delete_meetings_pg/leftover_meetings.rs"]
mod leftover_meetings;

const WEB_ORIGIN: &str = "https://work.example.test";
const PASSWORD: &str = "strong-password-1234";
const SERIES_START: &str = "2037-01-06T14:00:00";
const KEY1: &str = "2037-01-07T14:00:00.000Z";
const FIRST_KEY: &str = "2037-01-06T14:00:00.000Z";

/// A recording-free media plane: every call succeeds.
struct FakeMediaPlane;

impl MediaPlane for FakeMediaPlane {
    fn create_room<'a>(
        &'a self,
        _room: &'a str,
        _config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn delete_room<'a>(&'a self, _room: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn remove_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_all<'a>(
        &'a self,
        _room: &'a str,
        _keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn issue_join_token(
        &self,
        _room: &str,
        grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError> {
        Ok(JoinToken {
            token: format!("tok_{}", grant.identity),
            expires_at_secs: now_secs + 60,
        })
    }
}

fn real_provisioner(pool: &PgPool) -> Arc<dyn ConferenceProvisioner> {
    Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    )
}

fn calendar_svc(pool: &PgPool) -> EventService {
    EventService::new(pool.clone())
        .with_conference(real_provisioner(pool))
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()))
}

fn meetings_svc(pool: &PgPool) -> MeetingService {
    let media: Arc<dyn MediaPlane> = Arc::new(FakeMediaPlane);
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    MeetingService::new(pool.clone(), perm, Some(media), "wss://meet.example.test")
        .with_series(Arc::new(PgConferenceSeries::new(pool.clone())))
}

fn mc(caller: &Caller) -> achilles_meetings::Caller {
    achilles_meetings::Caller {
        user_id: caller.user_id,
        org_id: caller.org_id,
        role: caller.role,
        request_id: caller.request_id.clone(),
    }
}

fn team_svc(pool: &PgPool) -> TeamService {
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    TeamService::new(pool.clone(), perm)
}

async fn run_notice_jobs(pool: &PgPool, org: Uuid) {
    let registry = register_calendar_notice_handler(
        JobRegistry::new(),
        Arc::new(PgLinkedMeetingReader::new()),
    )
    .unwrap();
    for _ in 0..20 {
        let report = run_due_jobs_for_org(pool, &registry, org, Some(KIND_CALENDAR_NOTICE), 0, 500)
            .await
            .unwrap();
        if report.processed == 0 {
            return;
        }
    }
    panic!("calendar notice jobs did not drain");
}

async fn insert_user(pool: &PgPool, org: Uuid, name: &str, role: OrgRole) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, 'hash', 'active')",
    )
    .bind(user_id)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user_id)
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    Caller {
        user_id,
        org_id: org,
        role,
        request_id: None,
    }
}

struct World {
    pool: PgPool,
    org: Uuid,
    admin: Caller,
    host: Caller,
    attendee: Caller,
    extra: Caller,
    calendar: EventService,
}

async fn world(pool: &PgPool) -> World {
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Org')")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    World {
        pool: pool.clone(),
        org,
        admin: insert_user(pool, org, "Admin", OrgRole::Owner).await,
        host: insert_user(pool, org, "Host", OrgRole::Member).await,
        attendee: insert_user(pool, org, "Attendee", OrgRole::Member).await,
        extra: insert_user(pool, org, "Extra", OrgRole::Member).await,
        calendar: calendar_svc(pool),
    }
}

async fn make_team(w: &World, handle: &str, members: &[&Caller]) -> Uuid {
    team_svc(&w.pool)
        .create(
            &w.admin,
            CreateTeam {
                handle: handle.to_owned(),
                name: "Platform".to_owned(),
                description: String::new(),
                lead_id: w.host.user_id.to_string(),
                member_ids: members.iter().map(|c| c.user_id.to_string()).collect(),
                auto_space: false,
            },
        )
        .await
        .unwrap()
        .id
}

async fn delete_team(w: &World, caller: &Caller, team_id: Uuid) -> Result<(), ContactsError> {
    team_svc(&w.pool)
        .delete(caller, team_id, &PgTeamEventsRemoval::new())
        .await
}

fn timed(
    title: &str,
    layer: Option<&str>,
    team_id: Option<Uuid>,
    attendees: &[Uuid],
    start_local: &str,
    rrule: Option<&str>,
) -> CreateEvent {
    CreateEvent {
        title: title.to_owned(),
        layer: layer.map(str::to_owned),
        team_id: team_id.map(|id| id.to_string()),
        attendee_ids: Some(attendees.iter().map(Uuid::to_string).collect()),
        is_all_day: Some(false),
        start_local: Some(start_local.to_owned()),
        time_zone: Some("UTC".to_owned()),
        duration_minutes: Some(60),
        rrule: rrule.map(str::to_owned),
        ..Default::default()
    }
}

fn meeting_id_of(conference: &Option<Value>) -> Option<Uuid> {
    conference
        .as_ref()
        .and_then(|c| c.get("meetingId"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
}

/// Creates one event through the service and links its meeting.
async fn linked_event(w: &World, caller: &Caller, input: CreateEvent) -> (Uuid, Uuid) {
    let ev = w.calendar.create(caller, input).await.unwrap();
    let linked = w.calendar.add_conference(caller, ev.id).await.unwrap();
    let meeting_id = meeting_id_of(&linked.conference).expect("meeting linked");
    (ev.id, meeting_id)
}

struct MeetingRow {
    status: String,
    cancelled: bool,
    has_ended_at: bool,
}

async fn meeting_row(pool: &PgPool, meeting_id: Uuid) -> MeetingRow {
    let row = sqlx::query(
        "SELECT status, cancelled_at IS NOT NULL AS cancelled, \
                ended_at IS NOT NULL AS has_ended_at \
         FROM meetings WHERE id = $1",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap();
    MeetingRow {
        status: row.try_get("status").unwrap(),
        cancelled: row.try_get("cancelled").unwrap(),
        has_ended_at: row.try_get("has_ended_at").unwrap(),
    }
}

async fn event_exists(pool: &PgPool, org: Uuid, event_id: Uuid) -> bool {
    let n: i64 =
        sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE org_id = $1 AND id = $2")
            .bind(org)
            .bind(event_id)
            .fetch_one(pool)
            .await
            .unwrap();
    n == 1
}

async fn team_exists(pool: &PgPool, org: Uuid, team_id: Uuid) -> bool {
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM teams WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(team_id)
        .fetch_one(pool)
        .await
        .unwrap();
    n == 1
}

async fn pending_notices(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending' \
           AND payload->>'meetingId' = $3",
    )
    .bind(org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(meeting_id.hyphenated().to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn notice_rows(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND payload->>'meetingId' = $3",
    )
    .bind(org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(meeting_id.hyphenated().to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn participant_ids(pool: &PgPool, meeting_id: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT user_id FROM meeting_participants WHERE meeting_id = $1 ORDER BY user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn is_participant(pool: &PgPool, meeting_id: Uuid, user_id: Uuid) -> bool {
    participant_ids(pool, meeting_id).await.contains(&user_id)
}

async fn ended_frame_targets(pool: &PgPool, meeting_id: Uuid) -> Vec<Uuid> {
    let rows: Vec<(Option<Uuid>, Value)> = sqlx::query_as(
        "SELECT target_user_id, payload FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type = 'meeting.status_changed' \
         ORDER BY target_user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .filter(|(_, payload)| payload["status"] == "ended")
        .filter_map(|(target, _)| target)
        .collect()
}

async fn wall_at(pool: &PgPool, offset_min: i32) -> String {
    sqlx::query_scalar(
        "SELECT to_char((date_trunc('minute', now()) + make_interval(mins => $1)) \
                AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS')",
    )
    .bind(offset_min)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn bounded<T>(what: &str, fut: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(60), fut)
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"))
}

/// Waits until a backend other than the excluded ones blocks on `holder_pid`.
async fn wait_for_blocked(observer: &mut PgConnection, holder_pid: i32, exclude: &[i32]) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let rows: Vec<(i32, Vec<i32>)> = sqlx::query_as(
            "SELECT blocked.pid, pg_blocking_pids(blocked.pid) FROM pg_stat_activity blocked \
             WHERE blocked.datname = current_database()",
        )
        .fetch_all(&mut *observer)
        .await
        .unwrap();
        if rows
            .iter()
            .any(|(pid, blockers)| !exclude.contains(pid) && blockers.contains(&holder_pid))
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for a blocked backend; lock waits: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn backend_pid(conn: &mut PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *conn)
        .await
        .unwrap()
}

#[tokio::test]
async fn idle_meeting_ends_when_its_team_is_deleted() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (event_id, meeting_id) = linked_event(
        &w,
        &w.host,
        timed(
            "Team sync",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    assert_eq!(meeting_row(&db.pool, meeting_id).await.status, "idle");
    let participants_before = participant_ids(&db.pool, meeting_id).await;
    let mut expected_participants = vec![w.host.user_id, w.attendee.user_id];
    expected_participants.sort_unstable();
    assert_eq!(participants_before, expected_participants);

    delete_team(&w, &w.admin, team).await.unwrap();

    assert!(!team_exists(&db.pool, w.org, team).await);
    assert!(!event_exists(&db.pool, w.org, event_id).await);
    assert_eq!(pending_notices(&db.pool, w.org, meeting_id).await, 1);
    let due_now: bool = sqlx::query_scalar(
        "SELECT bool_and(run_at <= now()) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending' \
           AND payload->>'meetingId' = $3",
    )
    .bind(w.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(meeting_id.hyphenated().to_string())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(due_now, "the notice is due at once");

    run_notice_jobs(&db.pool, w.org).await;

    let row = meeting_row(&db.pool, meeting_id).await;
    assert_eq!(row.status, "ended");
    assert!(row.cancelled, "the cancel is recorded");
    assert!(row.has_ended_at);
    let attendee_view = meetings_svc(&db.pool)
        .get_meeting(&mc(&w.attendee), meeting_id)
        .await
        .unwrap();
    assert_eq!(
        attendee_view.meeting.end_reason,
        Some(EndReason::EventCancelled),
        "the attendee reads the derived event_cancelled reason"
    );
    assert_eq!(
        ended_frame_targets(&db.pool, meeting_id).await,
        participants_before,
        "one ended frame per participant"
    );
    assert_eq!(pending_notices(&db.pool, w.org, meeting_id).await, 0);

    db.finish().await;
}

#[tokio::test]
async fn live_call_runs_on_when_its_team_is_deleted() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let start = wall_at(&db.pool, 30).await;
    let (_event_id, meeting_id) = linked_event(
        &w,
        &w.host,
        timed(
            "Team sync",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            &start,
            None,
        ),
    )
    .await;
    let meetings = meetings_svc(&db.pool);
    meetings
        .join_meeting(&mc(&w.host), meeting_id)
        .await
        .unwrap();
    assert_eq!(meeting_row(&db.pool, meeting_id).await.status, "live");

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    let row = meeting_row(&db.pool, meeting_id).await;
    assert_eq!(row.status, "live", "the call runs on after the delete");
    assert!(row.cancelled, "the cancel is recorded");
    meetings
        .join_meeting(&mc(&w.attendee), meeting_id)
        .await
        .unwrap();

    meetings
        .end_meeting(&mc(&w.host), meeting_id)
        .await
        .unwrap();
    let row = meeting_row(&db.pool, meeting_id).await;
    assert_eq!(row.status, "ended", "host end closes it for good, not idle");
    assert!(row.has_ended_at);

    let err = meetings
        .join_meeting(&mc(&w.attendee), meeting_id)
        .await
        .unwrap_err();
    assert!(
        matches!(err, MeetingError::MeetingEnded),
        "a later join is refused, got {err:?}"
    );

    db.finish().await;
}

fn daily_series(layer: Option<&str>, team_id: Option<Uuid>, attendees: &[Uuid]) -> CreateEvent {
    timed(
        "Daily sync",
        layer,
        team_id,
        attendees,
        SERIES_START,
        Some("FREQ=DAILY;COUNT=5"),
    )
}

#[tokio::test]
async fn whole_series_and_its_occurrence_meeting_end_with_the_team() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    let master_id = master.id;
    // The occurrence gets its own meeting first; the series meeting added
    // afterwards leaves it in place on its row.
    let occurrence = w
        .calendar
        .add_occurrence_conference(&w.host, master_id, Some(KEY1))
        .await
        .unwrap();
    let own_meeting = meeting_id_of(&occurrence.conference).expect("own meeting linked");
    let linked = w.calendar.add_conference(&w.host, master_id).await.unwrap();
    let series_meeting = meeting_id_of(&linked.conference).expect("series meeting linked");
    assert_ne!(own_meeting, series_meeting);
    assert_eq!(meeting_row(&db.pool, own_meeting).await.status, "idle");

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    assert!(!event_exists(&db.pool, w.org, master_id).await);
    assert!(!event_exists(&db.pool, w.org, occurrence.id).await);
    for meeting_id in [series_meeting, own_meeting] {
        let row = meeting_row(&db.pool, meeting_id).await;
        assert_eq!(row.status, "ended", "meeting {meeting_id}");
        assert!(row.cancelled, "meeting {meeting_id}");
    }

    db.finish().await;
}

#[tokio::test]
async fn series_whose_exception_belongs_to_another_layer_goes_whole() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (master_id, series_meeting) = linked_event(
        &w,
        &w.host,
        daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
    )
    .await;
    let moved = w
        .calendar
        .update(
            &w.host,
            master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(KEY1.to_owned()),
                layer: Some(Some("personal".to_owned())),
                team_id: Some(None),
                title: Some(Some("Personal occurrence".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(moved.layer, "personal");

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    assert!(!event_exists(&db.pool, w.org, master_id).await);
    assert!(
        !event_exists(&db.pool, w.org, moved.id).await,
        "the personal-layer exception goes with its team master"
    );
    let row = meeting_row(&db.pool, series_meeting).await;
    assert_eq!(row.status, "ended");
    assert!(row.cancelled);

    db.finish().await;
}

#[tokio::test]
async fn moved_occurrence_is_removed_while_its_personal_series_stays() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee, &w.extra]).await;
    let (master_id, series_meeting) =
        linked_event(&w, &w.host, daily_series(None, None, &[w.attendee.user_id])).await;
    let moved = w
        .calendar
        .update(
            &w.host,
            master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(KEY1.to_owned()),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team.to_string())),
                attendee_ids: Some(Some(vec![
                    w.attendee.user_id.to_string(),
                    w.extra.user_id.to_string(),
                ])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        is_participant(&db.pool, series_meeting, w.extra.user_id).await,
        "the extra person reaches the series meeting through the moved occurrence"
    );

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    assert!(
        event_exists(&db.pool, w.org, master_id).await,
        "the series stays"
    );
    assert!(
        !event_exists(&db.pool, w.org, moved.id).await,
        "only the moved row goes"
    );
    let row = meeting_row(&db.pool, series_meeting).await;
    assert_ne!(row.status, "ended", "the series meeting stays open");
    assert!(!row.cancelled);
    assert!(
        !is_participant(&db.pool, series_meeting, w.extra.user_id).await,
        "the occurrence-only person loses access"
    );
    assert!(is_participant(&db.pool, series_meeting, w.attendee.user_id).await);
    let err = meetings_svc(&db.pool)
        .join_meeting(&mc(&w.extra), series_meeting)
        .await
        .unwrap_err();
    assert!(
        matches!(err, MeetingError::NotFound),
        "the extra person can no longer join, got {err:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn moved_occurrence_own_meeting_ends_while_the_series_goes_on() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(&w.host, daily_series(None, None, &[w.attendee.user_id]))
        .await
        .unwrap();
    let master_id = master.id;
    let occurrence = w
        .calendar
        .add_occurrence_conference(&w.host, master_id, Some(KEY1))
        .await
        .unwrap();
    let own_meeting = meeting_id_of(&occurrence.conference).expect("own meeting linked");
    let linked = w.calendar.add_conference(&w.host, master_id).await.unwrap();
    let series_meeting = meeting_id_of(&linked.conference).expect("series meeting linked");
    assert_ne!(own_meeting, series_meeting);
    let moved = w
        .calendar
        .update(
            &w.host,
            master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(KEY1.to_owned()),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team.to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(moved.layer, "team");
    assert_eq!(
        meeting_id_of(&moved.conference),
        Some(own_meeting),
        "the moved row keeps its own meeting"
    );

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    assert!(event_exists(&db.pool, w.org, master_id).await);
    assert!(!event_exists(&db.pool, w.org, moved.id).await);
    let own = meeting_row(&db.pool, own_meeting).await;
    assert_eq!(own.status, "ended");
    assert!(own.cancelled);
    let series = meeting_row(&db.pool, series_meeting).await;
    assert_ne!(series.status, "ended", "the series meeting goes on");
    assert!(!series.cancelled);

    db.finish().await;
}

#[tokio::test]
async fn unrelated_events_stay_and_a_non_admin_changes_nothing() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team_a = make_team(&w, "alpha", &[&w.attendee]).await;
    let team_b = make_team(&w, "beta", &[&w.attendee]).await;
    let (event_a, meeting_a) = linked_event(
        &w,
        &w.host,
        timed(
            "A sync",
            Some("team"),
            Some(team_a),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let (event_b, meeting_b) = linked_event(
        &w,
        &w.host,
        timed(
            "B sync",
            Some("team"),
            Some(team_b),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let (personal_id, personal_meeting) = linked_event(
        &w,
        &w.host,
        timed(
            "Personal sync",
            None,
            None,
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;

    // Another organization with its own team event and meeting.
    let org2 = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Other')")
        .bind(org2)
        .execute(&db.pool)
        .await
        .unwrap();
    let admin2 = insert_user(&db.pool, org2, "Admin Two", OrgRole::Owner).await;
    let host2 = insert_user(&db.pool, org2, "Host Two", OrgRole::Member).await;
    let attendee2 = insert_user(&db.pool, org2, "Attendee Two", OrgRole::Member).await;
    let team2 = team_svc(&db.pool)
        .create(
            &admin2,
            CreateTeam {
                handle: "gamma".to_owned(),
                name: "Gamma".to_owned(),
                description: String::new(),
                lead_id: host2.user_id.to_string(),
                member_ids: vec![attendee2.user_id.to_string()],
                auto_space: false,
            },
        )
        .await
        .unwrap()
        .id;
    let calendar2 = calendar_svc(&db.pool);
    let event2 = calendar2
        .create(
            &host2,
            timed(
                "Other org sync",
                Some("team"),
                Some(team2),
                &[attendee2.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();
    let linked2 = calendar2.add_conference(&host2, event2.id).await.unwrap();
    let meeting2 = meeting_id_of(&linked2.conference).expect("meeting linked");

    // A caller who is not an org admin changes nothing.
    let refused = delete_team(&w, &w.attendee, team_a).await.unwrap_err();
    assert!(
        matches!(refused, ContactsError::PermissionDenied),
        "got {refused:?}"
    );
    assert!(team_exists(&db.pool, w.org, team_a).await);
    assert!(event_exists(&db.pool, w.org, event_a).await);
    assert_eq!(meeting_row(&db.pool, meeting_a).await.status, "idle");
    assert_eq!(pending_notices(&db.pool, w.org, meeting_a).await, 0);

    // A team without events deletes as before.
    let empty_team = make_team(&w, "empty", &[&w.attendee]).await;
    delete_team(&w, &w.admin, empty_team).await.unwrap();
    assert!(!team_exists(&db.pool, w.org, empty_team).await);

    delete_team(&w, &w.admin, team_a).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    assert!(!event_exists(&db.pool, w.org, event_a).await);
    assert_eq!(meeting_row(&db.pool, meeting_a).await.status, "ended");
    for (event_id, meeting_id, org) in [
        (event_b, meeting_b, w.org),
        (personal_id, personal_meeting, w.org),
        (event2.id, meeting2, org2),
    ] {
        assert!(
            event_exists(&db.pool, org, event_id).await,
            "event {event_id}"
        );
        let row = meeting_row(&db.pool, meeting_id).await;
        assert_eq!(row.status, "idle", "meeting {meeting_id}");
        assert!(!row.cancelled, "meeting {meeting_id}");
        assert_eq!(
            pending_notices(&db.pool, org, meeting_id).await,
            0,
            "meeting {meeting_id}"
        );
    }
    assert!(team_exists(&db.pool, w.org, team_b).await);
    assert!(team_exists(&db.pool, org2, team2).await);

    db.finish().await;
}

#[tokio::test]
async fn a_delete_that_fails_after_removing_events_rolls_back() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (event_id, meeting_id) = linked_event(
        &w,
        &w.host,
        timed(
            "Team sync",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let notices_before = notice_rows(&db.pool, w.org, meeting_id).await;

    sqlx::raw_sql(
        "CREATE FUNCTION fail_team_delete() RETURNS trigger LANGUAGE plpgsql \
         AS $$ BEGIN RAISE EXCEPTION 'team delete refused by trigger'; END $$; \
         CREATE TRIGGER trg_fail_team_delete BEFORE DELETE ON teams \
         FOR EACH ROW EXECUTE FUNCTION fail_team_delete()",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    let result = delete_team(&w, &w.admin, team).await;
    assert!(
        matches!(result, Err(ContactsError::Database(_))),
        "got {result:?}"
    );

    sqlx::raw_sql(
        "DROP TRIGGER trg_fail_team_delete ON teams; \
         DROP FUNCTION fail_team_delete()",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    assert!(team_exists(&db.pool, w.org, team).await, "the team stays");
    assert!(
        event_exists(&db.pool, w.org, event_id).await,
        "the event stays"
    );
    assert_eq!(meeting_row(&db.pool, meeting_id).await.status, "idle");
    assert_eq!(
        pending_notices(&db.pool, w.org, meeting_id).await,
        0,
        "no notice was written"
    );
    assert_eq!(
        notice_rows(&db.pool, w.org, meeting_id).await,
        notices_before
    );

    db.finish().await;
}

/// Holds a `FOR NO KEY UPDATE` lock on the team row: it blocks the delete's
/// team lock but not the `FOR KEY SHARE` a calendar insert takes, so the
/// interleavings below can commit an event while the delete waits.
async fn hold_team_lock(
    pool: &PgPool,
    org: Uuid,
    team_id: Uuid,
) -> (sqlx::Transaction<'_, sqlx::Postgres>, i32) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM teams WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE")
        .bind(org)
        .bind(team_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let pid = backend_pid(&mut tx).await;
    (tx, pid)
}

async fn wait_until_delete_blocked(pool: &PgPool, holder_pid: i32) {
    let mut observer = pool.acquire().await.unwrap();
    let observer_pid = backend_pid(&mut observer).await;
    wait_for_blocked(&mut observer, holder_pid, &[observer_pid, holder_pid]).await;
}

#[tokio::test]
async fn event_created_while_the_delete_waits_for_the_team_lock_is_removed() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (_event_a, meeting_a) = linked_event(
        &w,
        &w.host,
        timed(
            "First sync",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;

    let (holder, holder_pid) = hold_team_lock(&db.pool, w.org, team).await;
    let svc = team_svc(&db.pool);
    let caller = w.admin.clone();
    let delete =
        tokio::spawn(async move { svc.delete(&caller, team, &PgTeamEventsRemoval::new()).await });
    wait_until_delete_blocked(&db.pool, holder_pid).await;

    let (event_b, meeting_b) = linked_event(
        &w,
        &w.host,
        timed(
            "Second sync",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;

    holder.rollback().await.unwrap();
    bounded("the paused delete", delete)
        .await
        .expect("join delete task")
        .unwrap();

    assert!(!event_exists(&db.pool, w.org, event_b).await);
    run_notice_jobs(&db.pool, w.org).await;
    for meeting_id in [meeting_a, meeting_b] {
        let row = meeting_row(&db.pool, meeting_id).await;
        assert_eq!(row.status, "ended", "meeting {meeting_id}");
        assert!(row.cancelled, "meeting {meeting_id}");
    }

    db.finish().await;
}

#[tokio::test]
async fn occurrence_edit_moving_into_the_team_while_the_delete_waits() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee, &w.extra]).await;
    let (master_id, series_meeting) =
        linked_event(&w, &w.host, daily_series(None, None, &[w.attendee.user_id])).await;
    let dummy = w
        .calendar
        .create(
            &w.host,
            timed(
                "Dummy sync",
                Some("team"),
                Some(team),
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();

    let (holder, holder_pid) = hold_team_lock(&db.pool, w.org, team).await;
    let svc = team_svc(&db.pool);
    let caller = w.admin.clone();
    let delete =
        tokio::spawn(async move { svc.delete(&caller, team, &PgTeamEventsRemoval::new()).await });
    wait_until_delete_blocked(&db.pool, holder_pid).await;

    let moved = bounded(
        "the occurrence edit",
        w.calendar.update(
            &w.host,
            master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(KEY1.to_owned()),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team.to_string())),
                attendee_ids: Some(Some(vec![
                    w.attendee.user_id.to_string(),
                    w.extra.user_id.to_string(),
                ])),
                ..Default::default()
            },
        ),
    )
    .await
    .unwrap();

    holder.rollback().await.unwrap();
    bounded("the paused delete", delete)
        .await
        .expect("join delete task")
        .unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    assert!(
        event_exists(&db.pool, w.org, master_id).await,
        "the series stays"
    );
    assert!(
        !event_exists(&db.pool, w.org, moved.id).await,
        "the row the edit moved into the team is removed by the delete"
    );
    assert!(!event_exists(&db.pool, w.org, dummy.id).await);
    let row = meeting_row(&db.pool, series_meeting).await;
    assert_ne!(row.status, "ended", "the series meeting stays open");
    assert!(
        !is_participant(&db.pool, series_meeting, w.extra.user_id).await,
        "the occurrence-only person loses access"
    );
    let orphaned_open: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meetings m \
         WHERE m.org_id = $1 AND m.calendar_event_id IS NOT NULL \
           AND m.status <> 'ended' \
           AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.id = m.calendar_event_id)",
    )
    .bind(w.org)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(orphaned_open, 0, "no open meeting without an event");

    db.finish().await;
}

#[tokio::test]
async fn two_deletes_of_teams_sharing_a_family_both_finish() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team1 = make_team(&w, "alpha", &[&w.attendee]).await;
    let team2 = make_team(&w, "beta", &[&w.attendee]).await;
    let (master_id, series_meeting) = linked_event(
        &w,
        &w.host,
        daily_series(Some("team"), Some(team1), &[w.attendee.user_id]),
    )
    .await;
    let moved = w
        .calendar
        .update(
            &w.host,
            master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(KEY1.to_owned()),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team2.to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let svc1 = team_svc(&db.pool);
    let caller1 = w.admin.clone();
    let first = tokio::spawn(async move {
        svc1.delete(&caller1, team1, &PgTeamEventsRemoval::new())
            .await
    });
    let svc2 = team_svc(&db.pool);
    let caller2 = w.admin.clone();
    let second = tokio::spawn(async move {
        svc2.delete(&caller2, team2, &PgTeamEventsRemoval::new())
            .await
    });
    bounded("both deletes", async {
        first.await.unwrap().unwrap();
        second.await.unwrap().unwrap();
    })
    .await;

    run_notice_jobs(&db.pool, w.org).await;
    assert!(!event_exists(&db.pool, w.org, master_id).await);
    assert!(!event_exists(&db.pool, w.org, moved.id).await);
    assert!(!team_exists(&db.pool, w.org, team1).await);
    assert!(!team_exists(&db.pool, w.org, team2).await);
    let row = meeting_row(&db.pool, series_meeting).await;
    assert_eq!(row.status, "ended");
    assert!(row.cancelled);

    db.finish().await;
}

/// A removal port double: fails its lock step a counted number of times,
/// then delegates to the real port.
struct FlakyPort {
    inner: PgTeamEventsRemoval,
    failures_left: AtomicUsize,
    retryable: bool,
    lock_calls: AtomicUsize,
    remove_calls: AtomicUsize,
}

impl TeamEventsRemoval<PgConnection> for FlakyPort {
    fn lock_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async move {
            self.lock_calls.fetch_add(1, Ordering::SeqCst);
            let failures = self.failures_left.load(Ordering::SeqCst);
            if failures > 0 {
                self.failures_left.fetch_sub(1, Ordering::SeqCst);
                return Err(TeamEventsError {
                    message: "secret_port_detail".to_owned(),
                    is_retryable: self.retryable,
                });
            }
            self.inner.lock_team_events(conn, org_id, team_id).await
        })
    }

    fn remove_team_events<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        team_id: Uuid,
    ) -> BoxFuture<'a, Result<(), TeamEventsError>> {
        Box::pin(async move {
            self.remove_calls.fetch_add(1, Ordering::SeqCst);
            self.inner.remove_team_events(conn, org_id, team_id).await
        })
    }
}

#[tokio::test]
async fn retryable_port_failures_retry_the_whole_delete() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;

    // Two retryable failures, then the real port runs: success in 3 calls.
    let team_ok = make_team(&w, "alpha", &[&w.attendee]).await;
    let (event_ok, meeting_ok) = linked_event(
        &w,
        &w.host,
        timed(
            "Retry sync",
            Some("team"),
            Some(team_ok),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let flaky = FlakyPort {
        inner: PgTeamEventsRemoval::new(),
        failures_left: AtomicUsize::new(2),
        retryable: true,
        lock_calls: AtomicUsize::new(0),
        remove_calls: AtomicUsize::new(0),
    };
    team_svc(&db.pool)
        .delete(&w.admin, team_ok, &flaky)
        .await
        .unwrap();
    assert_eq!(flaky.lock_calls.load(Ordering::SeqCst), 3);
    assert_eq!(flaky.remove_calls.load(Ordering::SeqCst), 1);
    assert!(!event_exists(&db.pool, w.org, event_ok).await);
    run_notice_jobs(&db.pool, w.org).await;
    assert_eq!(meeting_row(&db.pool, meeting_ok).await.status, "ended");

    // A third retryable failure answers an error after 3 attempts.
    let team_bad = make_team(&w, "beta", &[&w.attendee]).await;
    let (event_bad, _meeting_bad) = linked_event(
        &w,
        &w.host,
        timed(
            "Retry sync",
            Some("team"),
            Some(team_bad),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let always = FlakyPort {
        inner: PgTeamEventsRemoval::new(),
        failures_left: AtomicUsize::new(usize::MAX),
        retryable: true,
        lock_calls: AtomicUsize::new(0),
        remove_calls: AtomicUsize::new(0),
    };
    let err = team_svc(&db.pool)
        .delete(&w.admin, team_bad, &always)
        .await
        .unwrap_err();
    assert!(
        matches!(err, ContactsError::TeamEvents(ref cause) if cause.is_retryable),
        "got {err:?}"
    );
    assert_eq!(always.lock_calls.load(Ordering::SeqCst), 3);
    assert!(team_exists(&db.pool, w.org, team_bad).await);
    assert!(event_exists(&db.pool, w.org, event_bad).await);

    // A non-retryable failure is called once and answers 500 without its text.
    let team_once = make_team(&w, "gamma", &[&w.attendee]).await;
    let once = FlakyPort {
        inner: PgTeamEventsRemoval::new(),
        failures_left: AtomicUsize::new(1),
        retryable: false,
        lock_calls: AtomicUsize::new(0),
        remove_calls: AtomicUsize::new(0),
    };
    let err = team_svc(&db.pool)
        .delete(&w.admin, team_once, &once)
        .await
        .unwrap_err();
    assert_eq!(once.lock_calls.load(Ordering::SeqCst), 1);
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::Internal);
    assert_eq!(api.status(), 500);
    assert!(
        !api.public_message().contains("secret_port_detail"),
        "the port text stays in the log"
    );
    assert!(team_exists(&db.pool, w.org, team_once).await);

    db.finish().await;
}

/// `(instanceStart, run_at_ms)` of the pending reminder job of `event_id`.
async fn pending_reminder(pool: &PgPool, org: Uuid, event_id: Uuid) -> Option<(String, i64)> {
    sqlx::query_as(
        "SELECT payload->>'instanceStart', \
                trunc(extract(epoch FROM run_at) * 1000)::bigint \
         FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3 AND status = 'pending'",
    )
    .bind(org)
    .bind(KIND_CALENDAR_REMINDER)
    .bind(event_id.to_string())
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// Every reminder job status of `event_id`, oldest row first.
async fn reminder_job_statuses(pool: &PgPool, org: Uuid, event_id: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT status FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3 \
         ORDER BY created_at ASC, id ASC",
    )
    .bind(org)
    .bind(KIND_CALENDAR_REMINDER)
    .bind(event_id.to_string())
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Deleting the team of a series cancels the pending reminder job of its
/// master: the master's rows go with the team, so nothing is left to remind.
#[tokio::test]
async fn deleting_the_team_cancels_the_master_reminder_of_its_series() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            CreateEvent {
                reminder_minutes: Some(10),
                ..daily_series(Some("team"), Some(team), &[w.attendee.user_id])
            },
        )
        .await
        .unwrap();
    let scheduled = pending_reminder(&db.pool, w.org, master.id)
        .await
        .expect("the master has a pending reminder");
    assert_eq!(scheduled.0, FIRST_KEY);

    delete_team(&w, &w.admin, team).await.unwrap();
    assert!(!event_exists(&db.pool, w.org, master.id).await);
    assert_eq!(
        reminder_job_statuses(&db.pool, w.org, master.id).await,
        vec!["cancelled"]
    );
    assert!(pending_reminder(&db.pool, w.org, master.id).await.is_none());

    db.finish().await;
}

/// A personal series with a reminder whose next occurrence was moved into
/// the team: the delete removes the moved row and leaves the master one
/// pending reminder job again for that occurrence, which shows again from
/// the series rule.
#[tokio::test]
async fn deleting_the_team_gives_the_series_its_moved_occurrence_reminder_back() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            CreateEvent {
                reminder_minutes: Some(10),
                ..daily_series(None, None, &[w.attendee.user_id])
            },
        )
        .await
        .unwrap();
    let scheduled = pending_reminder(&db.pool, w.org, master.id)
        .await
        .expect("the master has a pending reminder");
    assert_eq!(scheduled.0, FIRST_KEY);

    // The first occurrence moves three days later and into the team, so the
    // master's reminder moves past it to the second occurrence.
    let moved = w
        .calendar
        .update(
            &w.host,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(FIRST_KEY.to_owned()),
                start_local: Some(Some("2037-01-09T09:00:00".to_owned())),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team.to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        pending_reminder(&db.pool, w.org, master.id)
            .await
            .unwrap()
            .0,
        KEY1,
        "the master's reminder moved past the moved occurrence"
    );

    delete_team(&w, &w.admin, team).await.unwrap();
    assert!(event_exists(&db.pool, w.org, master.id).await);
    assert!(!event_exists(&db.pool, w.org, moved.id).await);
    let again = pending_reminder(&db.pool, w.org, master.id)
        .await
        .expect("the master has a reminder again");
    assert_eq!(
        again, scheduled,
        "one pending reminder for the restored occurrence"
    );
    assert_eq!(
        reminder_job_statuses(&db.pool, w.org, master.id).await,
        vec!["pending"]
    );

    db.finish().await;
}

/// A delete whose transaction meets a held event row gives up at the 5 s
/// lock limit of `begin_request` after one try, answers 503 with
/// `Retry-After: 5`, and leaves everything unchanged; once the holder lets
/// go, the same delete works.
#[tokio::test]
async fn a_held_event_row_stops_the_delete_at_the_lock_limit_and_a_retry_works() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (event_id, meeting_id) = linked_event(
        &w,
        &w.host,
        timed(
            "Team sync",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;

    let mut holder = db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM calendar_events WHERE org_id = $1 AND id = $2 FOR UPDATE")
        .bind(w.org)
        .bind(event_id)
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let notices_before = notice_rows(&db.pool, w.org, meeting_id).await;
    let port = FlakyPort {
        inner: PgTeamEventsRemoval::new(),
        failures_left: AtomicUsize::new(0),
        retryable: false,
        lock_calls: AtomicUsize::new(0),
        remove_calls: AtomicUsize::new(0),
    };
    let svc = team_svc(&db.pool);
    let caller = w.admin.clone();
    let began = Instant::now();
    let result = bounded("the blocked delete", svc.delete(&caller, team, &port)).await;
    let elapsed = began.elapsed();
    let api = ApiError::from(result.unwrap_err());
    assert_eq!(api.code(), ErrorCode::Unavailable);
    assert_eq!(api.status(), 503);
    assert_eq!(api.retry_after(), Some(5));
    assert!(
        elapsed >= Duration::from_secs(4),
        "the delete waited for the 5 s lock limit, took {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(25),
        "the delete gave up instead of hanging, took {elapsed:?}"
    );
    assert_eq!(
        port.lock_calls.load(Ordering::SeqCst),
        1,
        "tried once, not three times"
    );
    assert_eq!(port.remove_calls.load(Ordering::SeqCst), 0);
    assert!(team_exists(&db.pool, w.org, team).await);
    assert!(event_exists(&db.pool, w.org, event_id).await);
    assert_eq!(meeting_row(&db.pool, meeting_id).await.status, "idle");
    assert_eq!(
        notice_rows(&db.pool, w.org, meeting_id).await,
        notices_before
    );
    assert_eq!(pending_notices(&db.pool, w.org, meeting_id).await, 0);

    holder.rollback().await.unwrap();
    delete_team(&w, &w.admin, team).await.unwrap();
    assert!(!team_exists(&db.pool, w.org, team).await);
    assert!(!event_exists(&db.pool, w.org, event_id).await);
    run_notice_jobs(&db.pool, w.org).await;
    let row = meeting_row(&db.pool, meeting_id).await;
    assert_eq!(row.status, "ended");
    assert!(row.cancelled);

    db.finish().await;
}

/// The notice a team delete wrote hits a held meeting row: the job run
/// counts as one failed try, the row stays `pending`, and it lands once the
/// holder lets go.
#[tokio::test]
async fn a_held_meeting_row_keeps_the_team_notice_pending_until_the_holder_lets_go() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (_event_id, meeting_id) = linked_event(
        &w,
        &w.host,
        timed(
            "Team sync",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;

    delete_team(&w, &w.admin, team).await.unwrap();
    assert_eq!(pending_notices(&db.pool, w.org, meeting_id).await, 1);

    let mut holder = db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(meeting_id)
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let registry = register_calendar_notice_handler(
        JobRegistry::new(),
        Arc::new(PgLinkedMeetingReader::new()),
    )
    .unwrap();
    let report = bounded(
        "the blocked notice run",
        run_due_jobs_for_org(
            &db.pool,
            &registry,
            w.org,
            Some(KIND_CALENDAR_NOTICE),
            0,
            10,
        ),
    )
    .await
    .unwrap();
    assert_eq!((report.retried, report.succeeded, report.failed), (1, 0, 0));
    let (status, attempts): (String, i32) = sqlx::query_as(
        "SELECT status, attempts FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND payload->>'meetingId' = $3 \
           AND payload->'ended' ? 'eventCancelled'",
    )
    .bind(w.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(meeting_id.hyphenated().to_string())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!((status.as_str(), attempts), ("pending", 1));
    assert_eq!(meeting_row(&db.pool, meeting_id).await.status, "idle");

    holder.rollback().await.unwrap();
    let report = run_due_jobs_for_org(
        &db.pool,
        &registry,
        w.org,
        Some(KIND_CALENDAR_NOTICE),
        3_600,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    let row = meeting_row(&db.pool, meeting_id).await;
    assert_eq!(row.status, "ended");
    assert!(row.cancelled);
    assert_eq!(pending_notices(&db.pool, w.org, meeting_id).await, 0);

    db.finish().await;
}

// ---- HTTP harness, as in the other server pg tests. ----

struct OkProbe;
impl ReadinessProbe for OkProbe {
    fn check_postgres(
        &self,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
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

fn build_router_no_media(pool: PgPool, auth_svc: Arc<AuthService>) -> Router {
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
        .with_conference(real_provisioner(&pool), false);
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

async fn invite_member(
    pool: &PgPool,
    auth_svc: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
    name: &str,
) -> Uuid {
    let mut tx = pool.begin().await.unwrap();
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
        .unwrap();
    tx.commit().await.unwrap();
    let token = prepared.link.rsplit_once("/invite/").unwrap().1;
    auth_svc
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .unwrap();
    prepared.user_id
}

async fn login_cookie(auth_svc: &AuthService, email: &str) -> String {
    let session = auth_svc.login(email, PASSWORD, &client()).await.unwrap();
    format!("achilles_session={}", session.token)
}

#[tokio::test]
async fn delete_route_answers_204_and_leaves_the_notice_without_a_media_plane() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth_svc = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));

    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    {
        let mut tx = pool.begin().await.unwrap();
        let invite = create_org_with_owner(
            &mut tx,
            &auth_svc,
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
        let token = invite.link.rsplit_once("/invite/").unwrap().1;
        auth_svc
            .accept_invite(token, PASSWORD, None, &client())
            .await
            .unwrap();
    }
    let host_id = invite_member(&pool, &auth_svc, org_id, owner_id, "host@acme.test", "Host").await;
    let attendee_id =
        invite_member(&pool, &auth_svc, org_id, owner_id, "bee@acme.test", "Bee").await;

    let owner = Caller {
        user_id: owner_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let host = Caller {
        user_id: host_id,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    };
    let team = team_svc(&pool)
        .create(
            &owner,
            CreateTeam {
                handle: "alpha".to_owned(),
                name: "Platform".to_owned(),
                description: String::new(),
                lead_id: host_id.to_string(),
                member_ids: vec![attendee_id.to_string()],
                auto_space: false,
            },
        )
        .await
        .unwrap()
        .id;
    let calendar = calendar_svc(&pool);
    let ev = calendar
        .create(
            &host,
            timed(
                "Route sync",
                Some("team"),
                Some(team),
                &[attendee_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();
    let linked = calendar.add_conference(&host, ev.id).await.unwrap();
    let meeting_id = meeting_id_of(&linked.conference).expect("meeting linked");

    let app = build_router_no_media(pool.clone(), Arc::clone(&auth_svc));
    let cookie = login_cookie(&auth_svc, "owner@acme.test").await;
    let request = Request::builder()
        .method("DELETE")
        .uri(format!("/v1/teams/{team}"))
        .header(header::COOKIE, cookie)
        .header(header::ORIGIN, WEB_ORIGIN)
        .body(Body::empty())
        .unwrap();
    let res = app.oneshot(request).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    let _ = res.into_body().collect().await.unwrap();

    assert!(!team_exists(&pool, org_id, team).await);
    assert!(!event_exists(&pool, org_id, ev.id).await);
    assert_eq!(
        pending_notices(&pool, org_id, meeting_id).await,
        1,
        "the notice row stays for the job runner"
    );
    assert_eq!(meeting_row(&pool, meeting_id).await.status, "idle");

    db.finish().await;
}
