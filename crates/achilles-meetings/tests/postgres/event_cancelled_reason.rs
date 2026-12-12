//! A meeting a whole-event cancel ends before it ever ran reads `event_cancelled`, while the
//! stored column keeps `host_ended` for a server that knows only the stored values. The list,
//! the detail and the `meeting.status_changed` frame all answer the derived value; a meeting
//! live at the cancel keeps its own reason when it closes.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{CreateEvent, PgConferenceSeries};
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use achilles_meetings::{EndReason, MediaPlane, MeetingStatus};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::calls_service::{insert_dm, make_call_service};
use crate::cancel_live::{Fixture, calendar_svc, run_reap, single_fixture};
use crate::pg::TestDb;
use crate::status_events::{FrameRow, create_meeting, frames};
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

struct RawRow {
    status: String,
    stored_end_reason: Option<String>,
    cancelled: bool,
    started: bool,
}

async fn raw_row(pool: &PgPool, meeting_id: Uuid) -> RawRow {
    let row = sqlx::query(
        "SELECT status, end_reason, cancelled_at IS NOT NULL AS cancelled, \
                started_at IS NOT NULL AS started \
         FROM meetings WHERE id = $1",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap();
    RawRow {
        status: row.try_get("status").unwrap(),
        stored_end_reason: row.try_get("end_reason").unwrap(),
        cancelled: row.try_get("cancelled").unwrap(),
        started: row.try_get("started").unwrap(),
    }
}

async fn ended_frames(pool: &PgPool, meeting_id: Uuid) -> Vec<FrameRow> {
    frames(pool, meeting_id, "meeting.status_changed")
        .await
        .into_iter()
        .filter(|row| row.payload["status"] == "ended")
        .collect()
}

/// A daily series with its meeting added, as `cancel_live` builds its own.
async fn series_fixture(pool: &PgPool) -> Fixture {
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
    let calendar = calendar_svc(pool);
    let start_wall: String = sqlx::query_scalar(
        "SELECT to_char((date_trunc('minute', now()) + make_interval(mins => -1460)) \
                AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let master = calendar
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Rotation handover".to_owned(),
                attendee_ids: Some(vec![attendee.to_string(), guest.to_string()]),
                is_all_day: Some(false),
                start_local: Some(start_wall),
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
        keys: Vec::new(),
    }
}

#[tokio::test]
async fn idle_whole_event_cancel_derives_event_cancelled_but_stores_host_ended() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let svc = fx.svc();

    let before = raw_row(&db.pool, fx.meeting_id).await;
    assert_eq!(before.status, "idle");
    assert!(!before.started && !before.cancelled);

    fx.cancel_single().await;

    // The detail answers the derived reason to host and attendee alike, and so does the list.
    let host_view = svc
        .get_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(host_view.meeting.status, MeetingStatus::Ended);
    assert_eq!(
        host_view.meeting.end_reason,
        Some(EndReason::EventCancelled)
    );
    let attendee_view = svc
        .get_meeting(&fx.attendee_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        attendee_view.meeting.end_reason,
        Some(EndReason::EventCancelled)
    );
    let page = svc
        .list_meetings(&fx.attendee_caller(), None, None)
        .await
        .unwrap();
    let listed = page
        .data
        .iter()
        .find(|m| m.id == fx.meeting_id)
        .expect("the cancelled meeting stays in the attendee list");
    assert_eq!(listed.status, MeetingStatus::Ended);
    assert_eq!(listed.end_reason, Some(EndReason::EventCancelled));

    // The frame the cancel sends carries the same derived value as the reads.
    let rows = ended_frames(&db.pool, fx.meeting_id).await;
    assert!(!rows.is_empty(), "the cancel emits an ended frame");
    for row in &rows {
        assert_eq!(row.payload["endReason"], "event_cancelled");
        assert_eq!(
            row.payload["endReason"].as_str(),
            Some(host_view.meeting.end_reason.unwrap().as_str())
        );
        assert!(row.payload["startedAt"].is_null());
    }

    // The stored column keeps the value the previous server knows.
    let raw = raw_row(&db.pool, fx.meeting_id).await;
    assert_eq!(raw.status, "ended");
    assert_eq!(raw.stored_end_reason.as_deref(), Some("host_ended"));
    assert!(raw.cancelled);
    assert!(!raw.started);

    db.finish().await;
}

#[tokio::test]
async fn series_meeting_that_ran_once_and_returned_to_idle_reads_event_cancelled() {
    let db = TestDb::new().await;
    let fx = series_fixture(&db.pool).await;
    let svc = fx.svc();
    let host = fx.host_caller();

    svc.join_meeting(&host, fx.meeting_id).await.unwrap();
    let live_raw = raw_row(&db.pool, fx.meeting_id).await;
    assert_eq!(live_raw.status, "live");
    assert!(live_raw.started);

    // The session closes back to idle for the next occurrence, clearing `started_at`.
    svc.end_meeting(&host, fx.meeting_id).await.unwrap();
    let idle = svc.get_meeting(&host, fx.meeting_id).await.unwrap();
    assert_eq!(idle.meeting.status, MeetingStatus::Idle);
    assert_eq!(idle.meeting.end_reason, None);
    let idle_raw = raw_row(&db.pool, fx.meeting_id).await;
    assert!(!idle_raw.started && idle_raw.stored_end_reason.is_none());

    fx.calendar
        .cancel_scoped(
            &fx.calendar_caller,
            fx.master_id,
            EditTarget {
                edit_scope: Some("all".to_owned()),
                instance_start: None,
            },
        )
        .await
        .unwrap();

    let view = svc.get_meeting(&host, fx.meeting_id).await.unwrap();
    assert_eq!(view.meeting.status, MeetingStatus::Ended);
    assert_eq!(view.meeting.end_reason, Some(EndReason::EventCancelled));
    let raw = raw_row(&db.pool, fx.meeting_id).await;
    assert_eq!(raw.stored_end_reason.as_deref(), Some("host_ended"));
    assert!(raw.cancelled);
    assert!(!raw.started);
    for row in ended_frames(&db.pool, fx.meeting_id).await {
        assert_eq!(row.payload["endReason"], "event_cancelled");
    }

    db.finish().await;
}

#[tokio::test]
async fn live_at_whole_cancel_shows_no_reason_then_closes_with_its_own() {
    let db = TestDb::new().await;

    // Host end: the close keeps `host_ended`, in the read and in the frame.
    let fx = single_fixture(&db.pool).await;
    let svc = fx.svc();
    let host = fx.host_caller();
    svc.join_meeting(&host, fx.meeting_id).await.unwrap();
    fx.cancel_single().await;

    let running = svc.get_meeting(&host, fx.meeting_id).await.unwrap();
    assert_eq!(running.meeting.status, MeetingStatus::Live);
    assert_eq!(running.meeting.end_reason, None);

    let closed = svc.end_meeting(&host, fx.meeting_id).await.unwrap();
    assert_eq!(closed.meeting.status, MeetingStatus::Ended);
    assert_eq!(closed.meeting.end_reason, Some(EndReason::HostEnded));
    let view = svc
        .get_meeting(&fx.attendee_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(view.meeting.end_reason, Some(EndReason::HostEnded));
    let raw = raw_row(&db.pool, fx.meeting_id).await;
    assert_eq!(raw.stored_end_reason.as_deref(), Some("host_ended"));
    assert!(raw.cancelled && raw.started);
    for row in ended_frames(&db.pool, fx.meeting_id).await {
        assert_eq!(row.payload["endReason"], "host_ended");
    }

    // Empty reaper: the close keeps `empty`.
    let fx = single_fixture(&db.pool).await;
    let svc = fx.svc();
    let host = fx.host_caller();
    svc.join_meeting(&host, fx.meeting_id).await.unwrap();
    fx.cancel_single().await;
    let running = svc.get_meeting(&host, fx.meeting_id).await.unwrap();
    assert_eq!(running.meeting.status, MeetingStatus::Live);
    assert_eq!(running.meeting.end_reason, None);

    sqlx::query(
        "UPDATE meetings SET started_at = now() - interval '2 minutes', \
         empty_since = now() - interval '61 seconds' WHERE id = $1",
    )
    .bind(fx.meeting_id)
    .execute(&db.pool)
    .await
    .unwrap();
    run_reap(&fx).await;

    let view = svc.get_meeting(&host, fx.meeting_id).await.unwrap();
    assert_eq!(view.meeting.status, MeetingStatus::Ended);
    assert_eq!(view.meeting.end_reason, Some(EndReason::Empty));
    let raw = raw_row(&db.pool, fx.meeting_id).await;
    assert_eq!(raw.stored_end_reason.as_deref(), Some("empty"));
    assert!(raw.cancelled && raw.started);
    for row in ended_frames(&db.pool, fx.meeting_id).await {
        assert_eq!(row.payload["endReason"], "empty");
    }

    db.finish().await;
}

#[tokio::test]
async fn link_removal_instant_and_call_keep_host_ended() {
    let db = TestDb::new().await;

    // Removing only the link (`DELETE /conference`) records no calendar cancel.
    let fx = single_fixture(&db.pool).await;
    let svc = fx.svc();
    fx.calendar
        .remove_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let view = svc
        .get_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(view.meeting.status, MeetingStatus::Ended);
    assert_eq!(view.meeting.end_reason, Some(EndReason::HostEnded));
    let raw = raw_row(&db.pool, fx.meeting_id).await;
    assert_eq!(raw.stored_end_reason.as_deref(), Some("host_ended"));
    assert!(!raw.cancelled);
    for row in ended_frames(&db.pool, fx.meeting_id).await {
        assert_eq!(row.payload["endReason"], "host_ended");
    }

    // An instant meeting and a call meeting have no calendar cancel to derive from.
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let media = FakeMediaPlane::new();
    let media_dyn: Arc<dyn MediaPlane> = Arc::clone(&media) as Arc<dyn MediaPlane>;
    let svc = make_service(db.pool.clone(), Some(Arc::clone(&media_dyn)));
    let host_c = caller(org, host, OrgRole::Member);

    let instant_id = create_meeting(&svc, &host_c, "instant", "Ad hoc", &[bob], false).await;
    svc.end_meeting(&host_c, instant_id).await.unwrap();
    let instant_view = svc.get_meeting(&host_c, instant_id).await.unwrap();
    assert_eq!(instant_view.meeting.status, MeetingStatus::Ended);
    assert_eq!(instant_view.meeting.end_reason, Some(EndReason::HostEnded));
    let raw = raw_row(&db.pool, instant_id).await;
    assert!(!raw.cancelled);
    for row in ended_frames(&db.pool, instant_id).await {
        assert_eq!(row.payload["endReason"], "host_ended");
    }

    // A ringing call cancelled before its meeting ever ran keeps `host_ended` too.
    let call_svc = make_call_service(db.pool.clone(), Some(media_dyn));
    let dm = insert_dm(&db.pool, org, host, bob).await;
    let started = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Video,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_meeting_id = started.call.snapshot.meeting_id;
    call_svc
        .cancel(&host_c, started.call.snapshot.id)
        .await
        .unwrap();
    let call_view = svc.get_meeting(&host_c, call_meeting_id).await.unwrap();
    assert_eq!(call_view.meeting.status, MeetingStatus::Ended);
    assert_eq!(call_view.meeting.end_reason, Some(EndReason::HostEnded));
    let raw = raw_row(&db.pool, call_meeting_id).await;
    assert_eq!(raw.stored_end_reason.as_deref(), Some("host_ended"));
    assert!(!raw.cancelled && !raw.started);
    for row in ended_frames(&db.pool, call_meeting_id).await {
        assert_eq!(row.payload["endReason"], "host_ended");
    }

    db.finish().await;
}
