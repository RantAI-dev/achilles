//! Past-meeting 30-day (720 h) expiry, `scheduleState`/`expiresAt` enrichment,
//! batched schedule lookup, query plan, and live-call continuity against PostgreSQL.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use achilles_auth::OrgRole;
use achilles_calendar::{
    CreateEvent, EventService, PgConferenceSeries, PgLinkedMeetingReader, UpdateEvent,
};
use achilles_core::meetings::{
    AvailabilityError, BoxFuture, ConferenceProvisioner, ConferenceSchedule, ConferenceSeries,
    MEETING_GRACE_MS,
};
use achilles_core::time::format_epoch_ms;
use achilles_meetings::{
    CreateMeetingInput, MediaPlane, MeetingError, MeetingScheduleState, MeetingService,
    MeetingStatus, MeetingsConferenceProvisioner, PgMeetingOpenCheck, SendMeetingMessageInput,
};
use achilles_message::MessageListParams;
use serde_json::json;
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

use super::occurrence_join::{fixture, fixture_rrule, series_times, wall_at};
use super::series_end::AlwaysFails;
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

const WEB_ORIGIN: &str = "https://work.example.test";

struct Env {
    pool: PgPool,
    org: Uuid,
    host: Uuid,
    attendee: Uuid,
    cal_caller: achilles_calendar::Caller,
    calendar: EventService,
    port: Arc<PgConferenceSeries>,
    svc: MeetingService,
}

async fn setup_env(pool: &PgPool) -> Env {
    let org = insert_org(pool, "ExpiryOrg").await;
    let host = insert_member(pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(pool, org, "Attendee", OrgRole::Member).await;
    let cal_caller = achilles_calendar::Caller {
        user_id: host,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    let provisioner: Arc<dyn ConferenceProvisioner> = Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    );
    let calendar = EventService::new(pool.clone())
        .with_conference(provisioner)
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()));
    let port = Arc::new(PgConferenceSeries::new(pool.clone()));
    let svc = make_service(
        pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    )
    .with_series(port.clone());
    Env {
        pool: pool.clone(),
        org,
        host,
        attendee,
        cal_caller,
        calendar,
        port,
        svc,
    }
}

fn meeting_id_of(conf: &Option<serde_json::Value>) -> Uuid {
    conf.as_ref()
        .and_then(|c| c.get("meetingId"))
        .and_then(serde_json::Value::as_str)
        .unwrap()
        .parse()
        .unwrap()
}

async fn create_timed(
    env: &Env,
    title: &str,
    start_local: String,
    rrule: Option<&str>,
    attendees: &[Uuid],
    with_conf: bool,
) -> (Uuid, Option<Uuid>) {
    let ev = env
        .calendar
        .create(
            &env.cal_caller,
            CreateEvent {
                title: title.to_owned(),
                attendee_ids: Some(attendees.iter().map(Uuid::to_string).collect()),
                is_all_day: Some(false),
                start_local: Some(start_local),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                rrule: rrule.map(str::to_owned),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mtg = if with_conf {
        Some(meeting_id_of(
            &env.calendar
                .add_conference(&env.cal_caller, ev.id)
                .await
                .unwrap()
                .conference,
        ))
    } else {
        None
    };
    (ev.id, mtg)
}

async fn create_timed_event(
    env: &Env,
    title: &str,
    offset_min: i32,
    rrule: Option<&str>,
) -> (Uuid, Uuid) {
    let wall = wall_at(&env.pool, offset_min).await;
    let (ev, mtg) = create_timed(env, title, wall, rrule, &[env.attendee], true).await;
    (ev, mtg.unwrap())
}

async fn create_all_day(
    env: &Env,
    title: &str,
    start_on: &str,
    end_on: &str,
    rrule: Option<&str>,
    with_conf: bool,
) -> (Uuid, Option<Uuid>) {
    let ev = env
        .calendar
        .create(
            &env.cal_caller,
            CreateEvent {
                title: title.to_owned(),
                attendee_ids: Some(vec![env.attendee.to_string()]),
                is_all_day: Some(true),
                start_on: Some(start_on.to_owned()),
                end_on: Some(end_on.to_owned()),
                rrule: rrule.map(str::to_owned),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mtg = if with_conf {
        Some(meeting_id_of(
            &env.calendar
                .add_conference(&env.cal_caller, ev.id)
                .await
                .unwrap()
                .conference,
        ))
    } else {
        None
    };
    (ev.id, mtg)
}

async fn move_timed_to(
    env: &Env,
    event_id: Uuid,
    edit_scope: Option<&str>,
    instance_start: Option<&str>,
    offset_min: i32,
) {
    let wall = wall_at(&env.pool, offset_min).await;
    let patch = UpdateEvent {
        edit_scope: edit_scope.map(str::to_owned),
        instance_start: instance_start.map(str::to_owned),
        start_local: Some(Some(wall)),
        ..Default::default()
    };
    env.calendar
        .update(&env.cal_caller, event_id, patch)
        .await
        .unwrap();
}

async fn event_end_ms(pool: &PgPool, event_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM end_at) * 1000)::bigint FROM calendar_events WHERE id = $1")
        .bind(event_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn utc_midnight_ms(pool: &PgPool, ymd: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM ($1::date::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint",
    )
    .bind(ymd)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn assert_grace_edges(port: &PgConferenceSeries, org: Uuid, event_id: Uuid, end_ms: i64) {
    let sched = port.schedules(org, &[event_id]).await.unwrap()[&event_id];
    assert_eq!(sched, ConferenceSchedule::EndsAt { end_ms });
    let edge = end_ms + MEETING_GRACE_MS;
    assert!(!port.series_ended(org, event_id, edge - 1).await.unwrap());
    assert!(port.series_ended(org, event_id, edge).await.unwrap());
}

async fn labels(
    svc: &MeetingService,
    who: &achilles_meetings::Caller,
    meeting_id: Uuid,
) -> (Option<MeetingScheduleState>, Option<String>) {
    let d = svc.get_meeting(who, meeting_id).await.unwrap();
    (d.meeting.schedule_state, d.meeting.expires_at)
}

#[tokio::test]
async fn grace_window_and_schedule_state_exact_edges_for_all_event_shapes() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let host_c = caller(env.org, env.host, OrgRole::Member);

    // 1. Single timed event: upcoming, grace, expired + exact boundary edges
    for (title, offset, expected) in [
        ("Future Sync", 120, MeetingScheduleState::Upcoming),
        ("Recent Sync", -180, MeetingScheduleState::Grace),
        ("Old Sync", -45_000, MeetingScheduleState::Expired),
    ] {
        let (ev, mtg) = create_timed_event(&env, title, offset, None).await;
        let end = event_end_ms(&env.pool, ev).await;
        assert_grace_edges(&env.port, env.org, ev, end).await;
        assert_eq!(
            labels(&env.svc, &host_c, mtg).await,
            (
                Some(expected),
                Some(format_epoch_ms(end + MEETING_GRACE_MS))
            )
        );
        if expected == MeetingScheduleState::Expired {
            assert!(matches!(
                env.svc.join_meeting(&host_c, mtg).await,
                Err(MeetingError::MeetingEnded)
            ));
        }
    }

    // 2. Single all-day event: (end_on + 2 days) 00:00:00.000Z + 720h
    let (ad_ev, ad_mtg) =
        create_all_day(&env, "AllDay", "2020-01-10", "2020-01-11", None, true).await;
    let ad_end = utc_midnight_ms(&env.pool, "2020-01-13").await;
    assert_grace_edges(&env.port, env.org, ad_ev, ad_end).await;
    assert_eq!(
        labels(&env.svc, &host_c, ad_mtg.unwrap()).await,
        (
            Some(MeetingScheduleState::Expired),
            Some(format_epoch_ms(ad_end + MEETING_GRACE_MS))
        )
    );

    // 3. Bounded all-day series extended by moved all-day occurrence
    let (ad_ser_ev, ad_ser_mtg) = create_all_day(
        &env,
        "AllDaySeries",
        "2020-02-01",
        "2020-02-01",
        Some("FREQ=DAILY;COUNT=3"),
        true,
    )
    .await;
    let ad_ser_mtg = ad_ser_mtg.unwrap();
    let rule_ad_end = utc_midnight_ms(&env.pool, "2020-02-05").await;
    assert_eq!(
        labels(&env.svc, &host_c, ad_ser_mtg).await.1,
        Some(format_epoch_ms(rule_ad_end + MEETING_GRACE_MS))
    );
    env.calendar
        .update(
            &env.cal_caller,
            ad_ser_ev,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some("2020-02-03T00:00:00.000Z".to_owned()),
                start_on: Some(Some("2020-02-10".to_owned())),
                end_on: Some(Some("2020-02-10".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let moved_ad_end = utc_midnight_ms(&env.pool, "2020-02-12").await;
    assert_grace_edges(&env.port, env.org, ad_ser_ev, moved_ad_end).await;
    assert_eq!(
        labels(&env.svc, &host_c, ad_ser_mtg).await.1,
        Some(format_epoch_ms(moved_ad_end + MEETING_GRACE_MS))
    );

    // 4. Bounded timed series extended IMMEDIATELY (before recurrence_end_at) by moved occurrence
    let fx = fixture(&db.pool, 60, 2, 60).await;
    let fx_host = caller(fx.org, fx.host, OrgRole::Member);
    let rule_end: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM recurrence_end_at) * 1000)::bigint FROM calendar_events WHERE id = $1")
        .bind(fx.master_id).fetch_one(&db.pool).await.unwrap();
    assert_eq!(
        labels(&fx.svc, &fx_host, fx.meeting_id).await.1,
        Some(format_epoch_ms(rule_end + MEETING_GRACE_MS))
    );
    fx.move_this(1, wall_at(&db.pool, 10_000).await).await;
    let moved_end: i64 = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM end_at) * 1000)::bigint FROM calendar_events WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NULL",
    ).bind(fx.org).bind(fx.master_id).fetch_one(&db.pool).await.unwrap();
    assert!(moved_end > rule_end);
    assert_eq!(
        labels(&fx.svc, &fx_host, fx.meeting_id).await.1,
        Some(format_epoch_ms(moved_end + MEETING_GRACE_MS))
    );
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[1].clone()),
                conference: Some(Some(
                    json!({ "provider": "zoom", "url": "https://z.test/1" }),
                )),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        labels(&fx.svc, &fx_host, fx.meeting_id).await.1,
        Some(format_epoch_ms(rule_end + MEETING_GRACE_MS))
    );

    // 5. Own meeting of one occurrence (timed & all-day) in an unbounded series
    let unb = fixture_rrule(&db.pool, -60, 3, 60, "FREQ=DAILY").await;
    let unb_host = caller(unb.org, unb.host, OrgRole::Member);
    assert_eq!(
        labels(&unb.svc, &unb_host, unb.meeting_id).await,
        (None, None)
    );

    let times = series_times(&db.pool, -1_460, 1_440, 3).await;
    let (unb2_id, _) = create_timed(
        &env,
        "Unbounded Timed",
        times[0].0.clone(),
        Some("FREQ=DAILY"),
        &[env.attendee],
        false,
    )
    .await;
    let own_timed = env
        .calendar
        .add_occurrence_conference(&env.cal_caller, unb2_id, Some(&times[1].1))
        .await
        .unwrap();
    let own_timed_end = event_end_ms(&env.pool, own_timed.id).await;
    assert_grace_edges(&env.port, env.org, own_timed.id, own_timed_end).await;
    assert_eq!(
        labels(&env.svc, &host_c, meeting_id_of(&own_timed.conference))
            .await
            .1,
        Some(format_epoch_ms(own_timed_end + MEETING_GRACE_MS))
    );

    let (ad_unb_id, _) = create_all_day(
        &env,
        "Unbounded AllDay",
        "2020-03-01",
        "2020-03-01",
        Some("FREQ=DAILY"),
        false,
    )
    .await;
    let own_ad = env
        .calendar
        .add_occurrence_conference(&env.cal_caller, ad_unb_id, Some("2020-03-02T00:00:00.000Z"))
        .await
        .unwrap();
    let own_ad_end = utc_midnight_ms(&env.pool, "2020-03-04").await;
    assert_grace_edges(&env.port, env.org, own_ad.id, own_ad_end).await;
    assert_eq!(
        labels(&env.svc, &host_c, meeting_id_of(&own_ad.conference)).await,
        (
            Some(MeetingScheduleState::Expired),
            Some(format_epoch_ms(own_ad_end + MEETING_GRACE_MS))
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn live_call_runs_on_across_30_day_limit_then_closes_to_idle_and_refuses_next_join() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let lobby_user = insert_member(&env.pool, env.org, "Lobby", OrgRole::Member).await;
    let (ev_id, mtg) = create_timed(
        &env,
        "Long Live",
        wall_at(&env.pool, -60).await,
        None,
        &[env.attendee, lobby_user],
        true,
    )
    .await;
    let meeting_id = mtg.unwrap();
    let host_c = caller(env.org, env.host, OrgRole::Member);
    let att_c = caller(env.org, env.attendee, OrgRole::Member);
    let lobby_c = caller(env.org, lobby_user, OrgRole::Member);

    sqlx::query("UPDATE meetings SET is_lobby_enabled = true WHERE id = $1")
        .bind(meeting_id)
        .execute(&env.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE meeting_participants SET admission_state = 'pending' WHERE meeting_id = $1 AND user_id = $2")
        .bind(meeting_id).bind(lobby_user).execute(&env.pool).await.unwrap();
    env.svc.join_meeting(&host_c, meeting_id).await.unwrap();

    // Shift the event >30 days into the past while the call is live.
    sqlx::query(
        "UPDATE calendar_events SET start_at = start_at - interval '31 days', end_at = end_at - interval '31 days', sort_at = sort_at - interval '31 days' WHERE id = $1",
    ).bind(ev_id).execute(&env.pool).await.unwrap();

    let live_detail = env.svc.get_meeting(&host_c, meeting_id).await.unwrap();
    assert_eq!(live_detail.meeting.status, MeetingStatus::Live);
    assert_eq!(
        live_detail.meeting.schedule_state,
        Some(MeetingScheduleState::Expired)
    );
    env.svc.join_meeting(&host_c, meeting_id).await.unwrap();
    env.svc.join_meeting(&att_c, meeting_id).await.unwrap();
    assert!(matches!(
        env.svc.join_meeting(&lobby_c, meeting_id).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    env.svc
        .admit_participant(&host_c, meeting_id, lobby_user)
        .await
        .unwrap();
    env.svc.join_meeting(&lobby_c, meeting_id).await.unwrap();
    env.svc
        .send_meeting_message(
            &host_c,
            meeting_id,
            SendMeetingMessageInput {
                body: "hello".to_owned(),
                idempotency_key: Some("k1".to_owned()),
            },
        )
        .await
        .unwrap();

    let closed = env.svc.end_meeting(&host_c, meeting_id).await.unwrap();
    assert_eq!(closed.meeting.status, MeetingStatus::Idle);
    assert_eq!(
        closed.meeting.schedule_state,
        Some(MeetingScheduleState::Expired)
    );
    assert!(matches!(
        env.svc.join_meeting(&host_c, meeting_id).await,
        Err(MeetingError::MeetingEnded)
    ));
    assert!(matches!(
        env.svc.join_meeting(&att_c, meeting_id).await,
        Err(MeetingError::MeetingEnded)
    ));
    assert_eq!(
        env.svc
            .list_meeting_messages(&host_c, meeting_id, &MessageListParams::default())
            .await
            .unwrap()
            .data
            .len(),
        1
    );
    assert!(matches!(
        env.svc
            .send_meeting_message(
                &host_c,
                meeting_id,
                SendMeetingMessageInput {
                    body: "after".to_owned(),
                    idempotency_key: Some("k2".to_owned())
                }
            )
            .await,
        Err(MeetingError::MeetingNotLive)
    ));

    db.finish().await;
}

#[tokio::test]
async fn moving_expired_event_or_extending_expired_series_reopens_without_title_only_reopen() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let host_c = caller(env.org, env.host, OrgRole::Member);
    let att_c = caller(env.org, env.attendee, OrgRole::Member);

    let (ev_id, mtg_id) = create_timed_event(&env, "Past One", -45_000, None).await;
    assert_eq!(
        labels(&env.svc, &host_c, mtg_id).await.0,
        Some(MeetingScheduleState::Expired)
    );
    assert!(matches!(
        env.svc.join_meeting(&att_c, mtg_id).await,
        Err(MeetingError::MeetingEnded)
    ));

    let extra = insert_member(&env.pool, env.org, "Extra", OrgRole::Member).await;
    env.calendar
        .update(
            &env.cal_caller,
            ev_id,
            UpdateEvent {
                title: Some(Some("Renamed Past One".to_owned())),
                description: Some(Some("Updated notes".to_owned())),
                attendee_ids: Some(Some(vec![env.attendee.to_string(), extra.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        labels(&env.svc, &host_c, mtg_id).await.0,
        Some(MeetingScheduleState::Expired)
    );
    assert!(matches!(
        env.svc.join_meeting(&att_c, mtg_id).await,
        Err(MeetingError::MeetingEnded)
    ));

    move_timed_to(&env, ev_id, None, None, 120).await;
    assert_eq!(
        labels(&env.svc, &host_c, mtg_id).await.0,
        Some(MeetingScheduleState::Upcoming)
    );
    env.svc.join_meeting(&att_c, mtg_id).await.unwrap();

    let (ser_id, ser_mtg) =
        create_timed_event(&env, "Past Series", -47_520, Some("FREQ=DAILY;COUNT=2")).await;
    assert_eq!(
        labels(&env.svc, &host_c, ser_mtg).await.0,
        Some(MeetingScheduleState::Expired)
    );
    assert!(matches!(
        env.svc.join_meeting(&att_c, ser_mtg).await,
        Err(MeetingError::MeetingEnded)
    ));
    env.calendar
        .update(
            &env.cal_caller,
            ser_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                rrule: Some(Some("FREQ=DAILY;COUNT=40".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        labels(&env.svc, &host_c, ser_mtg).await.0,
        Some(MeetingScheduleState::Upcoming)
    );
    env.svc.join_meeting(&att_c, ser_mtg).await.unwrap();

    db.finish().await;
}

#[tokio::test]
async fn cancelled_and_deleted_events_close_immediately_with_null_schedule_fields() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let host_c = caller(env.org, env.host, OrgRole::Member);

    let (ev1, mtg1) = create_timed_event(&env, "CancelledSoon", 240, None).await;
    EventService::new(env.pool.clone())
        .cancel(&env.cal_caller, ev1)
        .await
        .unwrap();
    assert!(matches!(
        env.svc.join_meeting(&host_c, mtg1).await,
        Err(MeetingError::MeetingEnded)
    ));
    assert_eq!(labels(&env.svc, &host_c, mtg1).await, (None, None));

    let (ev2, mtg2) = create_timed_event(&env, "DeletedSoon", 240, None).await;
    sqlx::query("DELETE FROM calendar_events WHERE id = $1")
        .bind(ev2)
        .execute(&env.pool)
        .await
        .unwrap();
    assert!(matches!(
        env.svc.join_meeting(&host_c, mtg2).await,
        Err(MeetingError::MeetingEnded)
    ));
    assert_eq!(labels(&env.svc, &host_c, mtg2).await, (None, None));

    let (ev3, mtg3) = create_timed_event(&env, "CancelledLive", 240, None).await;
    env.svc.join_meeting(&host_c, mtg3).await.unwrap();
    env.calendar.cancel(&env.cal_caller, ev3).await.unwrap();
    assert_eq!(labels(&env.svc, &host_c, mtg3).await, (None, None));

    let list = env
        .svc
        .list_meetings(&host_c, Some("50"), None)
        .await
        .unwrap();
    for m in &list.data {
        assert_eq!((m.schedule_state, &m.expires_at), (None, &None));
    }

    db.finish().await;
}

#[tokio::test]
async fn strict_join_check_order_ended_expired_locked_lobby() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let att_c = caller(env.org, env.attendee, OrgRole::Member);

    async fn setup_locked_pending(pool: &PgPool, mtg: Uuid, att: Uuid) {
        sqlx::query("UPDATE meetings SET is_locked = true, is_lobby_enabled = true WHERE id = $1")
            .bind(mtg)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("UPDATE meeting_participants SET admission_state = 'pending' WHERE meeting_id = $1 AND user_id = $2").bind(mtg).bind(att).execute(pool).await.unwrap();
    }
    async fn adm_of(pool: &PgPool, mtg: Uuid, att: Uuid) -> String {
        sqlx::query_scalar("SELECT admission_state FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2").bind(mtg).bind(att).fetch_one(pool).await.unwrap()
    }

    let (_ev_exp, mtg_exp) = create_timed_event(&env, "ExpiredLocked", -45_000, None).await;
    setup_locked_pending(&env.pool, mtg_exp, env.attendee).await;
    assert!(matches!(
        env.svc.join_meeting(&att_c, mtg_exp).await,
        Err(MeetingError::MeetingEnded)
    ));
    assert_eq!(adm_of(&env.pool, mtg_exp, env.attendee).await, "pending");

    sqlx::query("UPDATE meetings SET status = 'ended', ended_at = now(), end_reason = 'host_ended' WHERE id = $1").bind(mtg_exp).execute(&env.pool).await.unwrap();
    assert!(matches!(
        env.svc.join_meeting(&att_c, mtg_exp).await,
        Err(MeetingError::MeetingEnded)
    ));
    assert_eq!(adm_of(&env.pool, mtg_exp, env.attendee).await, "pending");

    let (_ev_gr, mtg_gr) = create_timed_event(&env, "GraceLocked", -180, None).await;
    setup_locked_pending(&env.pool, mtg_gr, env.attendee).await;
    assert!(matches!(
        env.svc.join_meeting(&att_c, mtg_gr).await,
        Err(MeetingError::MeetingLocked)
    ));
    assert_eq!(adm_of(&env.pool, mtg_gr, env.attendee).await, "pending");

    sqlx::query("UPDATE meetings SET is_locked = false WHERE id = $1")
        .bind(mtg_gr)
        .execute(&env.pool)
        .await
        .unwrap();
    assert!(matches!(
        env.svc.join_meeting(&att_c, mtg_gr).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    assert_eq!(adm_of(&env.pool, mtg_gr, env.attendee).await, "waiting");

    db.finish().await;
}

struct CountingSeriesPort {
    inner: Arc<PgConferenceSeries>,
    schedule_calls: AtomicUsize,
}

impl ConferenceSeries for CountingSeriesPort {
    fn series_ended<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> BoxFuture<'a, Result<bool, AvailabilityError>> {
        self.inner.series_ended(org_id, calendar_event_id, at_ms)
    }

    fn schedules<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError>> {
        self.schedule_calls.fetch_add(1, Ordering::SeqCst);
        self.inner.schedules(org_id, calendar_event_ids)
    }
}

#[tokio::test]
async fn list_meetings_batches_into_one_schedules_call_and_zero_when_none_eligible() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let host_c = caller(env.org, env.host, OrgRole::Member);

    for i in 0..4 {
        create_timed_event(&env, &format!("Upcoming {i}"), 120 + i * 30, None).await;
        create_timed_event(&env, &format!("Grace {i}"), -120 - i * 30, None).await;
        create_timed_event(&env, &format!("Expired {i}"), -45_000 - i * 30, None).await;
    }
    create_all_day(&env, "AllDay", "2020-01-10", "2020-01-10", None, true).await;
    create_timed_event(&env, "Bounded", 60, Some("FREQ=DAILY;COUNT=2")).await;
    create_timed_event(&env, "Unbounded", 60, Some("FREQ=DAILY")).await;
    let (ev_cancelled, _) = create_timed_event(&env, "Cancelled", 120, None).await;
    env.calendar
        .cancel(&env.cal_caller, ev_cancelled)
        .await
        .unwrap();
    for title in ["Instant", "Ended Instant"] {
        let created = env
            .svc
            .create_meeting(
                &host_c,
                CreateMeetingInput {
                    kind: "instant".to_owned(),
                    title: title.to_owned(),
                    participant_ids: vec![],
                    is_lobby_enabled: false,
                },
            )
            .await
            .unwrap();
        if title == "Ended Instant" {
            env.svc
                .end_meeting(&host_c, created.meeting.id)
                .await
                .unwrap();
        }
    }

    let counting = Arc::new(CountingSeriesPort {
        inner: env.port.clone(),
        schedule_calls: AtomicUsize::new(0),
    });
    let svc = make_service(
        env.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    )
    .with_series(counting.clone());

    let page = svc.list_meetings(&host_c, Some("50"), None).await.unwrap();
    assert!(page.data.len() >= 17, "got {}", page.data.len());
    assert_eq!(counting.schedule_calls.load(Ordering::SeqCst), 1);

    let by_title: HashMap<&str, _> = page.data.iter().map(|m| (m.title.as_str(), m)).collect();
    assert_eq!(
        by_title["Upcoming 0"].schedule_state,
        Some(MeetingScheduleState::Upcoming)
    );
    assert_eq!(
        by_title["Grace 0"].schedule_state,
        Some(MeetingScheduleState::Grace)
    );
    assert_eq!(
        by_title["Expired 0"].schedule_state,
        Some(MeetingScheduleState::Expired)
    );
    assert_eq!(
        by_title["AllDay"].schedule_state,
        Some(MeetingScheduleState::Expired)
    );
    assert_eq!(
        by_title["Bounded"].schedule_state,
        Some(MeetingScheduleState::Upcoming)
    );
    assert_eq!(by_title["Unbounded"].schedule_state, None);
    assert_eq!(by_title["Cancelled"].schedule_state, None);
    assert_eq!(by_title["Instant"].schedule_state, None);
    assert_eq!(by_title["Ended Instant"].schedule_state, None);

    let other_org = insert_org(&env.pool, "InstantsOnly").await;
    let other_host = insert_member(&env.pool, other_org, "H2", OrgRole::Member).await;
    let other_c = caller(other_org, other_host, OrgRole::Member);
    svc.create_meeting(
        &other_c,
        CreateMeetingInput {
            kind: "instant".to_owned(),
            title: "Only Instant".to_owned(),
            participant_ids: vec![],
            is_lobby_enabled: false,
        },
    )
    .await
    .unwrap();
    counting.schedule_calls.store(0, Ordering::SeqCst);
    let p2 = svc.list_meetings(&other_c, Some("50"), None).await.unwrap();
    assert_eq!(p2.data.len(), 1);
    assert_eq!(counting.schedule_calls.load(Ordering::SeqCst), 0);

    db.finish().await;
}

#[tokio::test]
async fn schedules_query_plan_uses_indexes_over_5000_rows() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "ScaleOrg").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;

    let single_ids: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO calendar_events ( \
             id, org_id, organizer_id, layer, kind, show_as, visibility, title, \
             is_all_day, start_local, time_zone, duration_minutes, start_at, end_at, sort_at, conference \
         ) \
         SELECT gen_random_uuid(), $1, $2, 'personal', 'event', 'busy', 'default', 'S ' || g, \
                false, '2026-01-01 09:00:00'::timestamp, 'UTC', 60, \
                '2026-01-01 09:00:00Z'::timestamptz + make_interval(hours => g), \
                '2026-01-01 10:00:00Z'::timestamptz + make_interval(hours => g), \
                '2026-01-01 09:00:00Z'::timestamptz + make_interval(hours => g), \
                jsonb_build_object('provider', 'achilles', 'meetingId', gen_random_uuid()::text, 'joinUrl', 'https://w.test/m') \
         FROM generate_series(1, 2500) AS g RETURNING id",
    ).bind(org).bind(host).fetch_all(&db.pool).await.unwrap();

    let master_ids: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO calendar_events ( \
             id, org_id, organizer_id, layer, kind, show_as, visibility, title, \
             is_all_day, start_local, time_zone, duration_minutes, start_at, end_at, sort_at, \
             rrule, recurrence_end_at, conference \
         ) \
         SELECT id, $1, $2, 'personal', 'event', 'busy', 'default', 'M ' || g, \
                false, '2026-01-01 09:00:00'::timestamp, 'UTC', 60, \
                '2026-01-01 09:00:00Z'::timestamptz, '2026-01-01 10:00:00Z'::timestamptz, '2026-01-01 09:00:00Z'::timestamptz, \
                'FREQ=DAILY;COUNT=5', '2026-01-05 10:00:00Z'::timestamptz, \
                jsonb_build_object('provider', 'achilles', 'meetingId', id::text, 'joinUrl', 'https://w.test/m') \
         FROM (SELECT gen_random_uuid() AS id, g FROM generate_series(1, 500) AS g) s RETURNING id",
    ).bind(org).bind(host).fetch_all(&db.pool).await.unwrap();

    let exc_ids: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO calendar_events ( \
             id, org_id, organizer_id, layer, kind, show_as, visibility, title, \
             is_all_day, start_local, time_zone, duration_minutes, start_at, end_at, sort_at, \
             series_id, recurrence_instance_start, conference \
         ) \
         SELECT gen_random_uuid(), $1, $2, 'personal', 'event', 'busy', 'default', 'E ' || k, \
                false, '2026-01-02 09:00:00'::timestamp, 'UTC', 60, \
                '2026-01-08 09:00:00Z'::timestamptz + make_interval(hours => k), \
                '2026-01-08 10:00:00Z'::timestamptz + make_interval(hours => k), \
                '2026-01-08 09:00:00Z'::timestamptz + make_interval(hours => k), \
                m_id, '2026-01-02 09:00:00Z'::timestamptz + make_interval(days => k), \
                jsonb_build_object('provider', 'achilles', 'meetingId', m_id::text, 'joinUrl', 'https://w.test/m') \
         FROM unnest($3::uuid[]) AS m_id CROSS JOIN generate_series(1, 5) AS k RETURNING id",
    ).bind(org).bind(host).bind(&master_ids).fetch_all(&db.pool).await.unwrap();

    sqlx::query("ANALYZE calendar_events")
        .execute(&db.pool)
        .await
        .unwrap();

    let mut sample_ids = Vec::with_capacity(50);
    sample_ids.extend_from_slice(&single_ids[..20]);
    sample_ids.extend_from_slice(&master_ids[..15]);
    sample_ids.extend_from_slice(&exc_ids[..15]);

    let explain_sql = format!(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) {}",
        PgConferenceSeries::SCHEDULES_SQL
    );
    let plan_lines: Vec<String> = sqlx::query_scalar(AssertSqlSafe(explain_sql))
        .bind(org)
        .bind(&sample_ids)
        .fetch_all(&db.pool)
        .await
        .unwrap();
    let plan = plan_lines.join("\n");
    eprintln!("=== SCHEDULES QUERY PLAN ===\n{plan}\n=== END PLAN ===");
    assert!(
        !plan.contains("Seq Scan"),
        "expected index scans only on 5,500 rows, got:\n{plan}"
    );

    db.finish().await;
}

#[tokio::test]
async fn failing_calendar_lookup_omits_schedule_labels_on_reads_while_join_still_fails_closed() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let host_c = caller(env.org, env.host, OrgRole::Member);
    let att_c = caller(env.org, env.attendee, OrgRole::Member);

    let (_ev_idle, mtg_idle) = create_timed_event(&env, "IdleFail", 120, None).await;
    let (_ev_live, mtg_live) = create_timed_event(&env, "LiveFail", 120, None).await;
    env.svc.join_meeting(&host_c, mtg_live).await.unwrap();

    let failing_svc = make_service(
        env.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    )
    .with_series(Arc::new(AlwaysFails));

    let page = failing_svc
        .list_meetings(&host_c, Some("50"), None)
        .await
        .unwrap();
    assert_eq!(page.data.len(), 2);
    for m in &page.data {
        assert_eq!((m.schedule_state, &m.expires_at), (None, &None));
    }
    assert_eq!(labels(&failing_svc, &host_c, mtg_idle).await, (None, None));
    assert!(matches!(
        failing_svc.join_meeting(&att_c, mtg_idle).await,
        Err(MeetingError::Internal { .. })
    ));
    failing_svc.join_meeting(&att_c, mtg_live).await.unwrap();

    db.finish().await;
}

#[tokio::test]
async fn turning_on_conference_for_past_event_over_30_days_reads_expired_until_moved() {
    let db = TestDb::new().await;
    let env = setup_env(&db.pool).await;
    let host_c = caller(env.org, env.host, OrgRole::Member);

    let (ev_id, mtg_id) = create_timed_event(&env, "Past Single", -45_000, None).await;
    assert_eq!(
        labels(&env.svc, &host_c, mtg_id).await.0,
        Some(MeetingScheduleState::Expired)
    );
    assert!(matches!(
        env.svc.join_meeting(&host_c, mtg_id).await,
        Err(MeetingError::MeetingEnded)
    ));
    move_timed_to(&env, ev_id, None, None, 60).await;
    assert_eq!(
        labels(&env.svc, &host_c, mtg_id).await.0,
        Some(MeetingScheduleState::Upcoming)
    );
    env.svc.join_meeting(&host_c, mtg_id).await.unwrap();

    let times = series_times(&db.pool, -45_000, 1_440, 3).await;
    let (master_id, _) = create_timed(
        &env,
        "Past Occ Own",
        times[0].0.clone(),
        Some("FREQ=DAILY"),
        &[env.attendee],
        false,
    )
    .await;
    let own_ev = env
        .calendar
        .add_occurrence_conference(&env.cal_caller, master_id, Some(&times[0].1))
        .await
        .unwrap();
    let own_mtg = meeting_id_of(&own_ev.conference);
    assert_eq!(
        labels(&env.svc, &host_c, own_mtg).await.0,
        Some(MeetingScheduleState::Expired)
    );
    assert!(matches!(
        env.svc.join_meeting(&host_c, own_mtg).await,
        Err(MeetingError::MeetingEnded)
    ));
    move_timed_to(&env, master_id, Some("this"), Some(&times[0].1), 120).await;
    assert_eq!(
        labels(&env.svc, &host_c, own_mtg).await.0,
        Some(MeetingScheduleState::Upcoming)
    );
    env.svc.join_meeting(&host_c, own_mtg).await.unwrap();

    db.finish().await;
}
