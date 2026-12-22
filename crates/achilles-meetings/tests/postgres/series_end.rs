//! The exact edges of `PgConferenceSeries::series_ended` against PostgreSQL: the port
//! is asked with the exact millisecond, read back from the stored columns, never with
//! a sleep. The demo mirror is apps/web/src/demo/__tests__/seriesEnded.test.ts.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::{CreateEvent, PgConferenceSeries, UpdateEvent};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{
    AvailabilityError, BoxFuture, ConferenceSchedule, ConferenceSeries, MEETING_GRACE_MS,
};
use achilles_meetings::{MediaPlane, MeetingError};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::cancel_live::calendar_svc;
use super::occurrence_join::{fixture, fixture_rrule, wall_at};
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

/// The master's stored `recurrence_end_at` in epoch milliseconds: the exact edge.
async fn column_end_ms(pool: &PgPool, master_id: Uuid) -> i64 {
    let stored: Option<i64> = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM recurrence_end_at) * 1000)::bigint \
         FROM calendar_events WHERE id = $1",
    )
    .bind(master_id)
    .fetch_one(pool)
    .await
    .unwrap();
    stored.expect("a bounded series stores recurrence_end_at")
}

async fn column_end_day(pool: &PgPool, master_id: Uuid) -> String {
    sqlx::query_scalar(
        "SELECT to_char(recurrence_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') \
         FROM calendar_events WHERE id = $1",
    )
    .bind(master_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The end of the one open exception of the series: a moved occurrence's own end.
async fn exception_end_ms(pool: &PgPool, org_id: Uuid, master_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM end_at) * 1000)::bigint FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 \
           AND recurrence_instance_start IS NOT NULL AND cancelled_at IS NULL",
    )
    .bind(org_id)
    .bind(master_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn ten_years_later_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM now() + interval '10 years') * 1000)::bigint",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn cancelled_last_occurrence_ends_at_its_last_end_exactly() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 3, 60).await;
    fx.cancel_this(2).await;

    // The rule's last end plus 30 days (720 h) is the edge: open through the grace window,
    // refused at `end + MEETING_GRACE_MS`.
    let edge_ms = column_end_ms(&fx.pool, fx.master_id).await;
    let grace_edge_ms = edge_ms + MEETING_GRACE_MS;
    assert!(
        !fx.ended_at_ms(edge_ms).await,
        "at the last end the series is still inside the 30-day grace window"
    );
    assert!(
        !fx.ended_at_ms(grace_edge_ms - 1).await,
        "one ms before 30 days past the last end the series is still open"
    );
    assert!(
        fx.ended_at_ms(grace_edge_ms).await,
        "at 30 days past the last end the series is closed"
    );
    db.finish().await;
}

#[tokio::test]
async fn idle_join_is_meeting_ended_when_every_occurrence_is_past() {
    let db = TestDb::new().await;
    // Three daily occurrences that ended over a day ago: still open inside 30 days.
    let inside = fixture(&db.pool, -4_460, 3, 60).await;
    inside.cancel_this(2).await;
    assert_eq!(inside.meeting_status().await, "idle");
    inside.join_ok(inside.attendee).await;

    // Three daily occurrences that all ended over 30 days ago; the last is cancelled.
    let fx = fixture(&db.pool, -47_520, 3, 60).await;
    fx.cancel_this(2).await;
    assert_eq!(fx.meeting_status().await, "idle");

    let err = fx.join_err(fx.attendee).await;
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn another_orgs_id_finds_no_row_and_answers_ended() {
    let db = TestDb::new().await;
    // Occurrence 0 is still running: the series stands and is open for its own org.
    let fx = fixture(&db.pool, -30, 3, 60).await;
    let now: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert!(
        !fx.ended_at_ms(now).await,
        "setup: the running series has not ended"
    );

    let other_org = insert_org(&fx.pool, "Other").await;
    let other = fx
        .port
        .series_ended(other_org, fx.master_id, now)
        .await
        .unwrap();
    assert!(
        other,
        "another org's id finds no row, which counts as ended"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_locked_meeting_whose_series_ended_answers_meeting_ended() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -47_520, 3, 60).await;
    fx.set_locked(true).await;

    // The series answer is judged under the row lock before the lock check.
    let err = fx.join_err(fx.attendee).await;
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn a_pending_attendee_is_not_moved_to_waiting_by_an_ended_series() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -47_520, 3, 60).await;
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

    let err = fx.join_err(fx.attendee).await;
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    let adm: String = sqlx::query_scalar(
        "SELECT admission_state FROM meeting_participants \
         WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(fx.meeting_id)
    .bind(fx.attendee)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(adm, "pending", "a refused join moves nobody to waiting");
    db.finish().await;
}

#[tokio::test]
async fn an_unbounded_daily_series_has_not_ended_ten_years_later() {
    let db = TestDb::new().await;
    let fx = fixture_rrule(&db.pool, -60, 3, 60, "FREQ=DAILY").await;

    let stored: Option<i64> = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM recurrence_end_at) * 1000)::bigint \
         FROM calendar_events WHERE id = $1",
    )
    .bind(fx.master_id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(stored, None, "an unbounded series stores no series end");

    assert!(
        !fx.ended_at_ms(ten_years_later_ms(&fx.pool).await).await,
        "an unbounded series never finishes, ten years on included"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_moved_last_occurrence_extends_the_end_only_while_it_holds_the_meeting() {
    let db = TestDb::new().await;
    // The last occurrence starts about now and runs an hour; move it two days later.
    let fx = fixture(&db.pool, -2_880, 3, 60).await;
    fx.move_this(2, wall_at(&fx.pool, 3_000).await).await;

    let rule_end_ms = column_end_ms(&fx.pool, fx.master_id).await;
    let moved_end_ms = exception_end_ms(&fx.pool, fx.org, fx.master_id).await;
    let rule_grace_edge = rule_end_ms + MEETING_GRACE_MS;
    let moved_grace_edge = moved_end_ms + MEETING_GRACE_MS;
    assert!(
        moved_end_ms > rule_end_ms,
        "setup: the moved end {moved_end_ms} is past the rule end {rule_end_ms}"
    );
    assert!(
        !fx.ended_at_ms(rule_grace_edge).await,
        "at 30 days past the rule's own last end the moved occurrence keeps the series open"
    );
    assert!(
        !fx.ended_at_ms(moved_grace_edge - 1).await,
        "one ms before 30 days past the moved end the series is still open"
    );
    assert!(
        fx.ended_at_ms(moved_grace_edge).await,
        "at 30 days past the moved end the series has expired"
    );

    // The same moved occurrence under another provider's link no longer belongs to this
    // meeting, so it stops extending the end.
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                conference: Some(Some(
                    json!({ "provider": "zoom", "url": "https://zoom.example.test/j/123" }),
                )),
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[2].clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        !fx.ended_at_ms(rule_grace_edge - 1).await,
        "one ms before 30 days past the rule end it is still open"
    );
    assert!(
        fx.ended_at_ms(rule_grace_edge).await,
        "a moved occurrence with another provider's link does not extend the end"
    );

    // Neither does it once it holds no link at all.
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                conference: Some(None),
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[2].clone()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        fx.ended_at_ms(rule_grace_edge).await,
        "a moved occurrence without a link does not extend the end"
    );
    db.finish().await;
}

struct AllDayFixture {
    org: Uuid,
    master_id: Uuid,
    port: Arc<PgConferenceSeries>,
}

/// A bounded all-day daily series, COUNT=3 from 2027-01-04, with its meeting linked.
async fn all_day_fixture(pool: &PgPool) -> AllDayFixture {
    let org = insert_org(pool, "Org").await;
    let host = insert_member(pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(pool, org, "Attendee", OrgRole::Member).await;
    let calendar_caller = achilles_calendar::Caller {
        user_id: host,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    let calendar = calendar_svc(pool);
    let master = calendar
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Focus day".to_owned(),
                attendee_ids: Some(vec![attendee.to_string()]),
                is_all_day: Some(true),
                start_on: Some("2027-01-04".to_owned()),
                end_on: Some("2027-01-04".to_owned()),
                rrule: Some("FREQ=DAILY;COUNT=3".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    calendar
        .add_conference(&calendar_caller, master.id)
        .await
        .unwrap();
    AllDayFixture {
        org,
        master_id: master.id,
        port: Arc::new(PgConferenceSeries::new(pool.clone())),
    }
}

// The edge is 2027-01-08T00:00:00Z: midnight two days after the last occurrence's day
// (2027-01-06), one day past that day's span end.
#[tokio::test]
async fn all_day_series_ends_at_2027_01_08_midnight_after_its_last_day() {
    let db = TestDb::new().await;
    let fx = all_day_fixture(&db.pool).await;

    let edge_ms = column_end_ms(&db.pool, fx.master_id).await;
    let grace_edge_ms = edge_ms + MEETING_GRACE_MS;
    assert_eq!(column_end_day(&db.pool, fx.master_id).await, "2027-01-08");
    assert!(
        !fx.port
            .series_ended(fx.org, fx.master_id, edge_ms)
            .await
            .unwrap(),
        "at 2027-01-08T00:00:00Z the series is still inside the 30-day grace window"
    );
    assert!(
        !fx.port
            .series_ended(fx.org, fx.master_id, grace_edge_ms - 1)
            .await
            .unwrap(),
        "one ms before 30 days past 2027-01-08T00:00:00Z the series is still open"
    );
    assert!(
        fx.port
            .series_ended(fx.org, fx.master_id, grace_edge_ms)
            .await
            .unwrap(),
        "at 30 days past 2027-01-08T00:00:00Z the series has expired"
    );
    db.finish().await;
}

pub(crate) struct AlwaysFails;

impl ConferenceSeries for AlwaysFails {
    fn series_ended<'a>(
        &'a self,
        _org_id: Uuid,
        _calendar_event_id: Uuid,
        _at_ms: i64,
    ) -> BoxFuture<'a, Result<bool, AvailabilityError>> {
        Box::pin(async { Err(AvailabilityError("boom".to_owned())) })
    }

    fn schedules<'a>(
        &'a self,
        _org_id: Uuid,
        _calendar_event_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError>> {
        Box::pin(async { Err(AvailabilityError("boom".to_owned())) })
    }
}

#[tokio::test]
async fn a_failing_series_port_refuses_idle_and_admits_live() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -30, 3, 60).await;
    let media: Arc<dyn MediaPlane> = FakeMediaPlane::new() as Arc<dyn MediaPlane>;
    let failing_port: Arc<dyn ConferenceSeries> = Arc::new(AlwaysFails);
    let svc = make_service(fx.pool.clone(), Some(media)).with_series(failing_port);
    let who = caller(fx.org, fx.attendee, OrgRole::Member);

    // Idle: the lookup failure is kept for the locked decision and answers an internal
    // error; the meeting stays idle.
    let err = match svc.join_meeting(&who, fx.meeting_id).await {
        Ok(_) => panic!("idle join behind a failing port should be refused"),
        Err(err) => err,
    };
    assert!(
        matches!(err, MeetingError::Internal { .. }),
        "idle join behind a failing port answers an internal error, got {err:?}"
    );
    assert_eq!(fx.meeting_status().await, "idle", "the meeting stays idle");
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::Internal);
    assert_eq!(api.status(), 500);

    // The same meeting live (started through the real port): the failing port is ignored.
    fx.join_ok(fx.host).await;
    assert_eq!(fx.meeting_status().await, "live");
    svc.join_meeting(&who, fx.meeting_id)
        .await
        .unwrap_or_else(|err| {
            panic!("live join behind a failing port should succeed, got {err:?}")
        });
    assert_eq!(fx.meeting_status().await, "live");
    db.finish().await;
}
