//! Cancelling a calendar event follows the Feishu rules (docs/calendar-meetings.md
//! "Meetings"): one cancelled occurrence never blocks the series link; cancelling the whole
//! event while the meeting is live lets it finish and then ends it for good; cancelling
//! while idle ends it at once; removing only the meeting still ends it at once. The racing
//! tests interleave a join and a whole cancel deterministically through `pg_blocking_pids`.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{
    CreateEvent, EventService, ListEventsQuery, PgConferenceSeries, PgLinkedMeetingReader,
    UpdateEvent,
};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::ConferenceProvisioner;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::{
    Caller, KIND_DELETE_ROOM, KIND_REAP, MediaPlane, MeetingError, MeetingService,
    MeetingsConferenceProvisioner, PgMeetingOpenCheck, UpdateMeetingSettingsInput,
    apply_livekit_webhook, register_job_handlers,
};
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

const WEB_ORIGIN: &str = "https://work.example.test";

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

async fn series_times(
    pool: &PgPool,
    base_offset_min: i32,
    step_min: i32,
    count: i32,
) -> Vec<(String, String)> {
    sqlx::query_as(
        "SELECT to_char((date_trunc('minute', now()) + make_interval(mins => $1 + $2 * g)) \
                AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS') AS wall, \
                to_char((date_trunc('minute', now()) + make_interval(mins => $1 + $2 * g)) \
                AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS key \
         FROM generate_series(0, $3 - 1) AS g",
    )
    .bind(base_offset_min)
    .bind(step_min)
    .bind(count)
    .fetch_all(pool)
    .await
    .unwrap()
}

pub(crate) async fn now_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(crate) struct Fixture {
    pub(crate) pool: PgPool,
    pub(crate) org: Uuid,
    pub(crate) host: Uuid,
    pub(crate) attendee: Uuid,
    pub(crate) guest: Uuid,
    pub(crate) calendar: EventService,
    pub(crate) calendar_caller: achilles_calendar::Caller,
    pub(crate) media: Arc<FakeMediaPlane>,
    pub(crate) port: Arc<PgConferenceSeries>,
    pub(crate) master_id: Uuid,
    pub(crate) meeting_id: Uuid,
    pub(crate) keys: Vec<String>,
}

pub(crate) fn calendar_svc(pool: &PgPool) -> EventService {
    let provisioner: Arc<dyn ConferenceProvisioner> = Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    );
    EventService::new(pool.clone())
        .with_conference(provisioner)
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()))
}

async fn base_parts(pool: &PgPool) -> (Uuid, Uuid, Uuid, Uuid, achilles_calendar::Caller) {
    let org = insert_org(pool, "Org").await;
    let host = insert_member(pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(pool, org, "Attendee", OrgRole::Member).await;
    let guest = insert_member(pool, org, "Guest", OrgRole::Guest).await;
    let calendar_caller = achilles_calendar::Caller {
        user_id: host,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    (org, host, attendee, guest, calendar_caller)
}

fn attendee_ids(attendee: Uuid, guest: Uuid) -> Vec<String> {
    vec![attendee.to_string(), guest.to_string()]
}

pub(crate) async fn single_fixture(pool: &PgPool) -> Fixture {
    let (org, host, attendee, guest, calendar_caller) = base_parts(pool).await;
    let calendar = calendar_svc(pool);
    let master = calendar
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Single sync".to_owned(),
                attendee_ids: Some(attendee_ids(attendee, guest)),
                is_all_day: Some(false),
                start_local: Some(wall_at(pool, 30).await),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let linked = calendar
        .add_conference(&calendar_caller, master.id)
        .await
        .unwrap();
    let meeting_id: Uuid = linked.conference.expect("conference linked")["meetingId"]
        .as_str()
        .expect("meeting id is a string")
        .parse()
        .expect("meeting id is a uuid");
    Fixture {
        pool: pool.clone(),
        org,
        host,
        attendee,
        guest,
        calendar,
        calendar_caller,
        media: FakeMediaPlane::new(),
        port: Arc::new(PgConferenceSeries::new(pool.clone())),
        master_id: master.id,
        meeting_id,
        keys: Vec::new(),
    }
}

/// A daily series whose second occurrence started 20 minutes ago and runs for 60 minutes.
async fn series_fixture(pool: &PgPool) -> Fixture {
    let (org, host, attendee, guest, calendar_caller) = base_parts(pool).await;
    let calendar = calendar_svc(pool);
    let times = series_times(pool, -1_460, 1_440, 5).await;
    let master = calendar
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Rotation handover".to_owned(),
                attendee_ids: Some(attendee_ids(attendee, guest)),
                is_all_day: Some(false),
                start_local: Some(times[0].0.clone()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=DAILY;COUNT=5".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let linked = calendar
        .add_conference(&calendar_caller, master.id)
        .await
        .unwrap();
    let meeting_id: Uuid = linked.conference.expect("conference linked")["meetingId"]
        .as_str()
        .expect("meeting id is a string")
        .parse()
        .expect("meeting id is a uuid");
    Fixture {
        pool: pool.clone(),
        org,
        host,
        attendee,
        guest,
        calendar,
        calendar_caller,
        media: FakeMediaPlane::new(),
        port: Arc::new(PgConferenceSeries::new(pool.clone())),
        master_id: master.id,
        meeting_id,
        keys: times.into_iter().map(|(_, key)| key).collect(),
    }
}

pub(crate) struct MeetingRow {
    pub(crate) status: String,
    pub(crate) end_reason: Option<String>,
    pub(crate) cancelled_at_ms: Option<i64>,
    reap_epoch: i32,
    has_ended_at: bool,
}

impl Fixture {
    pub(crate) fn svc(&self) -> MeetingService {
        let media: Arc<dyn MediaPlane> = Arc::clone(&self.media) as Arc<dyn MediaPlane>;
        make_service(self.pool.clone(), Some(media)).with_series(self.port.clone())
    }

    pub(crate) fn host_caller(&self) -> Caller {
        caller(self.org, self.host, OrgRole::Member)
    }

    pub(crate) fn attendee_caller(&self) -> Caller {
        caller(self.org, self.attendee, OrgRole::Member)
    }

    fn guest_caller(&self) -> Caller {
        caller(self.org, self.guest, OrgRole::Guest)
    }

    pub(crate) async fn join_ok(&self, who: &Caller) {
        self.svc()
            .join_meeting(who, self.meeting_id)
            .await
            .unwrap_or_else(|err| panic!("join by {} should succeed, got {err:?}", who.user_id));
    }

    pub(crate) async fn join_err(&self, who: &Caller) -> MeetingError {
        self.svc()
            .join_meeting(who, self.meeting_id)
            .await
            .expect_err("join should be refused")
    }

    pub(crate) async fn meeting_row(&self) -> MeetingRow {
        let row = sqlx::query(
            "SELECT status, end_reason, reap_epoch, ended_at IS NOT NULL AS has_ended_at, \
                    trunc(extract(epoch FROM cancelled_at) * 1000)::bigint AS cancelled_at_ms \
             FROM meetings WHERE id = $1",
        )
        .bind(self.meeting_id)
        .fetch_one(&self.pool)
        .await
        .unwrap();
        MeetingRow {
            status: row.try_get("status").unwrap(),
            end_reason: row.try_get("end_reason").unwrap(),
            cancelled_at_ms: row.try_get("cancelled_at_ms").unwrap(),
            reap_epoch: row.try_get("reap_epoch").unwrap(),
            has_ended_at: row.try_get("has_ended_at").unwrap(),
        }
    }

    pub(crate) async fn pending_meeting_jobs(&self, kind: &str) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = $2 AND status = 'pending' \
               AND payload->>'meetingId' = $3",
        )
        .bind(self.org)
        .bind(kind)
        .bind(self.meeting_id.hyphenated().to_string())
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    async fn pending_reminder_jobs(&self) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = 'calendar.reminder' AND status = 'pending' \
               AND dedupe_key = $2",
        )
        .bind(self.org)
        .bind(self.master_id.hyphenated().to_string())
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    async fn admission_state(&self, user_id: Uuid) -> String {
        sqlx::query_scalar(
            "SELECT admission_state FROM meeting_participants \
             WHERE meeting_id = $1 AND user_id = $2",
        )
        .bind(self.meeting_id)
        .bind(user_id)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    async fn connect(&self, user_id: Uuid) {
        sqlx::query(
            "UPDATE meeting_participants SET connected_at = now(), livekit_sid = 'PA_x' \
             WHERE meeting_id = $1 AND user_id = $2",
        )
        .bind(self.meeting_id)
        .bind(user_id)
        .execute(&self.pool)
        .await
        .unwrap();
    }

    async fn cancel_this(&self, index: usize) {
        self.calendar
            .cancel_scoped(
                &self.calendar_caller,
                self.master_id,
                EditTarget {
                    edit_scope: Some("this".to_owned()),
                    instance_start: Some(self.keys[index].clone()),
                },
            )
            .await
            .unwrap();
    }

    async fn cancel_whole_series(&self) {
        self.calendar
            .cancel_scoped(
                &self.calendar_caller,
                self.master_id,
                EditTarget {
                    edit_scope: Some("all".to_owned()),
                    instance_start: None,
                },
            )
            .await
            .unwrap();
    }

    pub(crate) async fn cancel_single(&self) {
        self.calendar
            .cancel(&self.calendar_caller, self.master_id)
            .await
            .unwrap();
    }
}

pub(crate) async fn run_reap(fx: &Fixture) {
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() \
         WHERE kind = $1 AND status = 'pending' AND payload->>'meetingId' = $2",
    )
    .bind(KIND_REAP)
    .bind(fx.meeting_id.hyphenated().to_string())
    .execute(&fx.pool)
    .await
    .unwrap();
    let media: Arc<dyn MediaPlane> = Arc::clone(&fx.media) as Arc<dyn MediaPlane>;
    let registry = register_job_handlers(JobRegistry::new(), Some(media)).unwrap();
    let report = run_due_jobs_for_org(&fx.pool, &registry, fx.org, Some(KIND_REAP), 0, 50)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1, "reap ran for {}", fx.meeting_id);
}

pub(crate) fn assert_meeting_ended(err: &MeetingError) {
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    let api = ApiError::from(MeetingError::MeetingEnded);
    assert_eq!(api.code(), ErrorCode::MeetingEnded);
    assert_eq!(api.status(), 409);
}

#[tokio::test]
async fn join_allowed_during_a_cancelled_occurrence_idle_and_live() {
    let db = TestDb::new().await;

    // Idle: the host starts the meeting in the cancelled occurrence's slot.
    let fx = series_fixture(&db.pool).await;
    fx.cancel_this(1).await;
    fx.join_ok(&fx.attendee_caller()).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.join_ok(&fx.guest_caller()).await;
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "live");
    assert_eq!(
        row.cancelled_at_ms, None,
        "one occurrence cancel marks nothing"
    );

    // Live: cancelling the current occurrence afterwards still admits everyone.
    let fx = series_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.cancel_this(1).await;
    fx.join_ok(&fx.attendee_caller()).await;
    fx.join_ok(&fx.guest_caller()).await;
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "live");
    assert_eq!(row.cancelled_at_ms, None);

    db.finish().await;
}

#[tokio::test]
async fn calendar_still_shows_the_cancelled_occurrence() {
    let db = TestDb::new().await;
    let fx = series_fixture(&db.pool).await;
    fx.cancel_this(1).await;

    let from: String = sqlx::query_scalar(
        "SELECT to_char(now() - interval '3 days', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    let to: String = sqlx::query_scalar(
        "SELECT to_char(now() + interval '7 days', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    let list = |include: &str| {
        let from = from.clone();
        let to = to.clone();
        let fx_pool = fx.pool.clone();
        let caller = fx.calendar_caller.clone();
        let include = include.to_owned();
        async move {
            let query = ListEventsQuery::parse_with_include_cancelled(
                Some(&from),
                Some(&to),
                Some("50"),
                None,
                Some(&include),
            )
            .unwrap();
            calendar_svc(&fx_pool)
                .list(&caller, query)
                .await
                .unwrap()
                .data
        }
    };

    let with_cancelled = list("true").await;
    let cancelled: Vec<_> = with_cancelled
        .iter()
        .filter(|item| item.cancelled_at.is_some())
        .collect();
    assert_eq!(cancelled.len(), 1, "items: {with_cancelled:?}");
    assert_eq!(cancelled[0].start_at, fx.keys[1]);

    let live_only = list("false").await;
    assert!(live_only.iter().all(|item| item.cancelled_at.is_none()));

    // The cancelled occurrence's own slot does not fire a reminder either: a whole-series
    // cancel leaves no pending reminder job behind.
    fx.cancel_whole_series().await;
    assert_eq!(fx.pending_reminder_jobs().await, 0);

    db.finish().await;
}

#[tokio::test]
async fn whole_cancel_while_live_keeps_the_session_and_its_controls() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.connect(fx.host).await;
    let before = fx.meeting_row().await;
    assert_eq!(before.status, "live");
    assert_eq!(fx.pending_meeting_jobs(KIND_REAP).await, 1);
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 0);

    fx.cancel_single().await;

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "live", "the session keeps running");
    assert!(row.cancelled_at_ms.is_some(), "the cancel is recorded");
    assert_eq!(
        row.reap_epoch, before.reap_epoch,
        "the reap epoch is untouched"
    );
    assert_eq!(
        fx.pending_meeting_jobs(KIND_REAP).await,
        1,
        "reap job untouched"
    );
    assert_eq!(
        fx.pending_meeting_jobs(KIND_DELETE_ROOM).await,
        0,
        "no room delete is scheduled"
    );
    let host_connected: bool = sqlx::query_scalar(
        "SELECT connected_at IS NOT NULL FROM meeting_participants \
         WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(fx.meeting_id)
    .bind(fx.host)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert!(host_connected, "nobody is disconnected");

    // The meetings list still shows the running meeting of the cancelled event.
    let listed = fx
        .svc()
        .list_meetings(&fx.host_caller(), None, None)
        .await
        .unwrap();
    assert!(
        listed
            .data
            .iter()
            .any(|m| m.id == fx.meeting_id && m.status == achilles_meetings::MeetingStatus::Live),
        "list: {:?}",
        listed
            .data
            .iter()
            .map(|m| (m.id, m.status))
            .collect::<Vec<_>>()
    );

    // Everyone on the roster still joins, guest included.
    fx.join_ok(&fx.attendee_caller()).await;
    fx.join_ok(&fx.guest_caller()).await;

    // Lock, mute and kick still work.
    let host = fx.host_caller();
    fx.svc()
        .update_settings(
            &host,
            fx.meeting_id,
            UpdateMeetingSettingsInput {
                is_locked: Some(true),
                is_lobby_enabled: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let locked_err = fx.join_err(&fx.attendee_caller()).await;
    assert!(
        matches!(locked_err, MeetingError::MeetingLocked),
        "got {locked_err:?}"
    );
    fx.svc()
        .update_settings(
            &host,
            fx.meeting_id,
            UpdateMeetingSettingsInput {
                is_locked: Some(false),
                is_lobby_enabled: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    fx.join_ok(&fx.attendee_caller()).await;
    fx.svc()
        .mute_participant(&host, fx.meeting_id, fx.attendee)
        .await
        .unwrap();
    fx.svc()
        .kick_participant(&host, fx.meeting_id, fx.guest)
        .await
        .unwrap();
    let rejected_err = fx.join_err(&fx.guest_caller()).await;
    assert!(
        matches!(rejected_err, MeetingError::MeetingRejected),
        "got {rejected_err:?}"
    );
    assert_eq!(fx.meeting_row().await.status, "live");

    db.finish().await;
}

#[tokio::test]
async fn lobby_still_works_after_a_whole_cancel_while_live() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    sqlx::query("UPDATE meetings SET is_lobby_enabled = true WHERE id = $1")
        .bind(fx.meeting_id)
        .execute(&fx.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE meeting_participants SET admission_state = 'pending' \
         WHERE meeting_id = $1 AND role <> 'host'",
    )
    .bind(fx.meeting_id)
    .execute(&fx.pool)
    .await
    .unwrap();
    fx.join_ok(&fx.host_caller()).await;

    let knock = fx.join_err(&fx.attendee_caller()).await;
    assert!(
        matches!(knock, MeetingError::MeetingNotAdmitted),
        "got {knock:?}"
    );
    assert_eq!(fx.admission_state(fx.attendee).await, "waiting");

    fx.cancel_single().await;
    assert_eq!(fx.meeting_row().await.status, "live");

    let host = fx.host_caller();
    fx.svc()
        .admit_participant(&host, fx.meeting_id, fx.attendee)
        .await
        .unwrap();
    fx.join_ok(&fx.attendee_caller()).await;

    let guest_knock = fx.join_err(&fx.guest_caller()).await;
    assert!(
        matches!(guest_knock, MeetingError::MeetingNotAdmitted),
        "got {guest_knock:?}"
    );
    fx.svc()
        .deny_participant(&host, fx.meeting_id, fx.guest)
        .await
        .unwrap();
    let rejected = fx.join_err(&fx.guest_caller()).await;
    assert!(
        matches!(rejected, MeetingError::MeetingRejected),
        "got {rejected:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn host_end_after_a_whole_cancel_ends_the_meeting_for_good() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.connect(fx.host).await;
    fx.cancel_single().await;
    assert_eq!(fx.meeting_row().await.status, "live");

    fx.svc()
        .end_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("host_ended"));
    assert!(row.cancelled_at_ms.is_some());
    assert!(row.has_ended_at);
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 1);
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    db.finish().await;
}

async fn live_cancelled_fixture(pool: &PgPool) -> Fixture {
    let fx = single_fixture(pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.cancel_single().await;
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "live");
    assert!(row.cancelled_at_ms.is_some());
    fx
}

#[tokio::test]
async fn empty_reaper_after_a_whole_cancel_ends_with_empty_reason() {
    let db = TestDb::new().await;
    let fx = live_cancelled_fixture(&db.pool).await;
    sqlx::query(
        "UPDATE meetings SET started_at = now() - interval '2 minutes', \
                empty_since = now() - interval '61 seconds' \
         WHERE id = $1",
    )
    .bind(fx.meeting_id)
    .execute(&fx.pool)
    .await
    .unwrap();

    run_reap(&fx).await;

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("empty"));
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 1);
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    db.finish().await;
}

#[tokio::test]
async fn max_duration_reaper_after_a_whole_cancel_ends_with_max_duration_reason() {
    let db = TestDb::new().await;
    let fx = live_cancelled_fixture(&db.pool).await;
    sqlx::query("UPDATE meetings SET started_at = now() - interval '13 hours' WHERE id = $1")
        .bind(fx.meeting_id)
        .execute(&fx.pool)
        .await
        .unwrap();

    run_reap(&fx).await;

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("max_duration"));
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 1);
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    db.finish().await;
}

#[tokio::test]
async fn room_finished_after_a_whole_cancel_then_the_reaper_ends_it() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    let room = format!("m_{}", fx.meeting_id);
    let host_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(fx.meeting_id)
    .bind(fx.host)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    let joined = serde_json::to_vec(&json!({
        "id": "evt_cancel_live_joined",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": host_pid.to_string(), "sid": "PA_host" },
    }))
    .unwrap();
    assert_eq!(
        apply_livekit_webhook(&fx.pool, &joined).await.unwrap(),
        achilles_meetings::WebhookOutcome::Handled
    );
    fx.cancel_single().await;

    let finished = serde_json::to_vec(&json!({
        "id": "evt_cancel_live_finished",
        "event": "room_finished",
        "room": { "name": room },
    }))
    .unwrap();
    assert_eq!(
        apply_livekit_webhook(&fx.pool, &finished).await.unwrap(),
        achilles_meetings::WebhookOutcome::Handled
    );
    assert_eq!(
        fx.meeting_row().await.status,
        "live",
        "room_finished only starts the empty timer"
    );

    sqlx::query("UPDATE meetings SET empty_since = now() - interval '61 seconds' WHERE id = $1")
        .bind(fx.meeting_id)
        .execute(&fx.pool)
        .await
        .unwrap();
    run_reap(&fx).await;

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("empty"));
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    db.finish().await;
}

#[tokio::test]
async fn cancelling_while_idle_ends_the_meeting_at_once() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    assert_eq!(fx.meeting_row().await.status, "idle");

    fx.cancel_single().await;

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("host_ended"));
    assert!(row.cancelled_at_ms.is_some());
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    db.finish().await;
}

#[tokio::test]
async fn cutting_following_at_the_first_occurrence_while_live_stamps_and_runs_on() {
    let db = TestDb::new().await;
    let fx = series_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;

    // The cut at the first occurrence is a whole-event cancel for the meeting: the
    // session runs on with the mark, as for any event_cancelled while live.
    fx.calendar
        .cancel_scoped(
            &fx.calendar_caller,
            fx.master_id,
            EditTarget {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(fx.keys[0].clone()),
            },
        )
        .await
        .unwrap();

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "live");
    assert!(row.cancelled_at_ms.is_some(), "the cancel is recorded");
    assert_eq!(fx.pending_meeting_jobs(KIND_REAP).await, 1);
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 0);
    fx.join_ok(&fx.attendee_caller()).await;

    db.finish().await;
}

#[tokio::test]
async fn cancelling_the_whole_series_while_idle_ends_the_meeting_at_once() {
    let db = TestDb::new().await;
    let fx = series_fixture(&db.pool).await;
    assert_eq!(fx.meeting_row().await.status, "idle");

    fx.cancel_whole_series().await;

    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("host_ended"));
    assert!(
        row.cancelled_at_ms.is_some(),
        "the whole-event cancel stamps the meeting"
    );
    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);

    db.finish().await;
}

#[tokio::test]
async fn an_idle_meeting_stamped_cancelled_counts_as_ended() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    // An older server version closed a marked meeting back to idle; the event itself still
    // stands, so only the stamp on the meeting row can refuse this join.
    sqlx::query("UPDATE meetings SET cancelled_at = now() WHERE id = $1")
        .bind(fx.meeting_id)
        .execute(&fx.pool)
        .await
        .unwrap();

    assert_meeting_ended(&fx.join_err(&fx.attendee_caller()).await);
    assert_eq!(fx.meeting_row().await.status, "idle");

    db.finish().await;
}

#[tokio::test]
async fn a_repeated_whole_cancel_changes_nothing_live_or_after_the_end() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.cancel_single().await;
    let marked = fx.meeting_row().await;
    assert_eq!(marked.status, "live");
    assert!(marked.cancelled_at_ms.is_some());

    // The repeat DELETE reaches the meeting again through the early return, and the
    // live branch leaves the existing mark untouched.
    fx.cancel_single().await;
    let repeated = fx.meeting_row().await;
    assert_eq!(repeated.status, "live");
    assert_eq!(repeated.cancelled_at_ms, marked.cancelled_at_ms);
    assert_eq!(repeated.reap_epoch, marked.reap_epoch);
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 0);

    fx.svc()
        .end_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();
    let ended = fx.meeting_row().await;
    assert_eq!(ended.status, "ended");
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 1);

    fx.cancel_single().await;
    let after_repeat = fx.meeting_row().await;
    assert_eq!(after_repeat.status, "ended");
    assert_eq!(after_repeat.cancelled_at_ms, ended.cancelled_at_ms);
    assert_eq!(after_repeat.end_reason, ended.end_reason);
    assert_eq!(after_repeat.reap_epoch, ended.reap_epoch);
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 1);

    // A first cancel whose post-commit call never landed (no provisioner bound) is
    // delivered by the repeated DELETE's early return.
    let fx = single_fixture(&db.pool).await;
    EventService::new(fx.pool.clone())
        .cancel(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    assert_eq!(fx.meeting_row().await.status, "idle");
    fx.cancel_single().await;
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert!(row.cancelled_at_ms.is_some());

    db.finish().await;
}

#[tokio::test]
async fn removing_only_the_meeting_while_live_ends_it_from_every_path() {
    let db = TestDb::new().await;

    // DELETE /conference.
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.calendar
        .remove_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(
        row.cancelled_at_ms, None,
        "link removal records no calendar cancel"
    );

    // A PATCH that drops the link.
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.cancelled_at_ms, None);

    // A PATCH that replaces the link with another provider's.
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                conference: Some(Some(json!({
                    "provider": "zoom",
                    "url": "https://zoom.example.test/j/123",
                }))),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.cancelled_at_ms, None);

    // A PATCH that turns the event ooo.
    let fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.cancelled_at_ms, None);

    // The port's cancel after a calendar cancel still ends the live meeting at once.
    let fx = live_cancelled_fixture(&db.pool).await;
    let port = MeetingsConferenceProvisioner::new(fx.pool.clone(), WEB_ORIGIN);
    port.cancel(fx.org, fx.meeting_id).await.unwrap();
    let row = fx.meeting_row().await;
    assert_eq!(row.status, "ended");
    assert_eq!(row.end_reason.as_deref(), Some("host_ended"));
    assert_eq!(fx.pending_meeting_jobs(KIND_DELETE_ROOM).await, 1);

    db.finish().await;
}
