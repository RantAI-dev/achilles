//! The occurrence join gate against PostgreSQL, with the real calendar implementation bound:
//! a join whose current occurrence is cancelled is refused for attendee and host alike, a moved
//! occurrence wins over a cancelled slot, and a live overrunning session stays joinable.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{CreateEvent, EventService, PgConferenceOccurrences, UpdateEvent};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{ConferenceOccurrences, ConferenceProvisioner, OccurrenceState};
use achilles_meetings::{MediaPlane, MeetingError, MeetingService, MeetingsConferenceProvisioner};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

const WEB_ORIGIN: &str = "https://work.example.test";

/// The wall clocks and instance keys of `count` occurrences from one `now()` snapshot, so every
/// key matches the master's expansion exactly.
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

async fn epoch_at(pool: &PgPool, offset_min: i32) -> i64 {
    sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM now() + make_interval(mins => $1)) * 1000)::bigint",
    )
    .bind(offset_min)
    .fetch_one(pool)
    .await
    .unwrap()
}

struct Fixture {
    pool: PgPool,
    org: Uuid,
    host: Uuid,
    attendee: Uuid,
    calendar: EventService,
    calendar_caller: achilles_calendar::Caller,
    svc: MeetingService,
    port: Arc<PgConferenceOccurrences>,
    master_id: Uuid,
    meeting_id: Uuid,
    keys: Vec<String>,
}

/// A daily series (60-minute occurrences unless `duration_min` says otherwise) whose first
/// occurrence starts `base_offset_min` minutes from the truncated database minute, with its
/// Achilles meeting provisioned and linked the way the server does it.
async fn fixture(pool: &PgPool, base_offset_min: i32, count: usize, duration_min: i32) -> Fixture {
    let org = insert_org(pool, "Org").await;
    let host = insert_member(pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(pool, org, "Attendee", OrgRole::Member).await;
    let times = series_times(pool, base_offset_min, 1_440, count as i32).await;
    let calendar_caller = achilles_calendar::Caller {
        user_id: host,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    let provisioner: Arc<dyn ConferenceProvisioner> =
        Arc::new(MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN));
    let calendar = EventService::new(pool.clone()).with_conference(provisioner);
    let master = calendar
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Rotation handover".to_owned(),
                attendee_ids: Some(vec![attendee.to_string()]),
                is_all_day: Some(false),
                start_local: Some(times[0].0.clone()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(i64::from(duration_min)),
                rrule: Some(format!("FREQ=DAILY;COUNT={count}")),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let linked = calendar
        .add_conference(&calendar_caller, master.id)
        .await
        .unwrap();
    let conference = linked.conference.expect("conference linked");
    let meeting_id: Uuid = conference["meetingId"]
        .as_str()
        .expect("meeting id is a string")
        .parse()
        .expect("meeting id is a uuid");
    let port = Arc::new(PgConferenceOccurrences::new(pool.clone()));
    let media = FakeMediaPlane::new();
    let svc = make_service(pool.clone(), Some(media as Arc<dyn MediaPlane>))
        .with_occurrences(port.clone());
    Fixture {
        pool: pool.clone(),
        org,
        host,
        attendee,
        calendar,
        calendar_caller,
        svc,
        port,
        master_id: master.id,
        meeting_id,
        keys: times.into_iter().map(|(_, key)| key).collect(),
    }
}

impl Fixture {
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

    async fn cancel_following(&self, index: usize) {
        self.calendar
            .cancel_scoped(
                &self.calendar_caller,
                self.master_id,
                EditTarget {
                    edit_scope: Some("following".to_owned()),
                    instance_start: Some(self.keys[index].clone()),
                },
            )
            .await
            .unwrap();
    }

    async fn move_this(&self, index: usize, new_start_wall: String) {
        let mut patch = UpdateEvent {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(self.keys[index].clone()),
            ..Default::default()
        };
        patch.start_local = Some(Some(new_start_wall));
        self.calendar
            .update(&self.calendar_caller, self.master_id, patch)
            .await
            .unwrap();
    }

    async fn set_live(&self, started_offset_min: i32) {
        sqlx::query(
            "UPDATE meetings SET status = 'live', \
                    started_at = now() + make_interval(mins => $1) \
             WHERE id = $2",
        )
        .bind(started_offset_min)
        .bind(self.meeting_id)
        .execute(&self.pool)
        .await
        .unwrap();
    }

    async fn set_locked(&self, locked: bool) {
        sqlx::query("UPDATE meetings SET is_locked = $1 WHERE id = $2")
            .bind(locked)
            .bind(self.meeting_id)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn meeting_status(&self) -> String {
        sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
            .bind(self.meeting_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn state_at(&self, offset_min: i32) -> OccurrenceState {
        let at_ms = epoch_at(&self.pool, offset_min).await;
        self.port
            .occurrence_at(self.org, self.master_id, at_ms)
            .await
            .unwrap()
    }

    async fn join_ok(&self, user_id: Uuid) {
        let who = caller(self.org, user_id, OrgRole::Member);
        self.svc
            .join_meeting(&who, self.meeting_id)
            .await
            .unwrap_or_else(|err| panic!("join by {user_id} should succeed, got {err:?}"));
    }

    async fn join_err(&self, user_id: Uuid) -> MeetingError {
        let who = caller(self.org, user_id, OrgRole::Member);
        self.svc
            .join_meeting(&who, self.meeting_id)
            .await
            .expect_err("join should be refused")
    }
}

fn assert_occurrence_cancelled(err: &MeetingError) {
    assert!(
        matches!(err, MeetingError::MeetingOccurrenceCancelled),
        "expected occurrence-cancelled, got {err:?}"
    );
    let api = ApiError::from(MeetingError::MeetingOccurrenceCancelled);
    assert_eq!(api.code(), ErrorCode::MeetingOccurrenceCancelled);
    assert_eq!(api.status(), 409);
}

#[tokio::test]
async fn join_refused_during_a_cancelled_occurrence_and_in_its_early_window() {
    let db = TestDb::new().await;
    // Occurrence 1 started 20 minutes ago and runs for 60; cancel it.
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.cancel_this(1).await;
    assert!(matches!(
        fx.state_at(-10).await,
        OccurrenceState::Cancelled { .. }
    ));
    assert_occurrence_cancelled(&fx.join_err(fx.attendee).await);
    assert_occurrence_cancelled(&fx.join_err(fx.host).await);

    // The same series, with the occurrence starting in 10 minutes: its early-join window
    // already covers now, so a join is refused before the occurrence has begun.
    let fx = fixture(&db.pool, -1_430, 5, 60).await;
    fx.cancel_this(1).await;
    assert!(matches!(
        fx.state_at(0).await,
        OccurrenceState::Cancelled { .. }
    ));
    assert_occurrence_cancelled(&fx.join_err(fx.attendee).await);
    db.finish().await;
}

#[tokio::test]
async fn join_between_occurrences_is_allowed() {
    let db = TestDb::new().await;
    // Occurrence 0 ended 90 minutes ago; the next one is tomorrow.
    let fx = fixture(&db.pool, -150, 3, 60).await;
    assert_eq!(fx.state_at(0).await, OccurrenceState::None);
    fx.join_ok(fx.attendee).await;
    db.finish().await;
}

#[tokio::test]
async fn an_open_occurrence_beside_a_cancelled_one_is_joinable() {
    let db = TestDb::new().await;
    // Occurrence 0 is in progress (started 30 minutes ago); occurrence 1, a day later, is
    // cancelled. The join targets the open one.
    let fx = fixture(&db.pool, -30, 3, 60).await;
    fx.cancel_this(1).await;
    assert!(matches!(fx.state_at(0).await, OccurrenceState::Open { .. }));
    fx.join_ok(fx.attendee).await;
    db.finish().await;
}

#[tokio::test]
async fn moved_occurrence_is_joinable_at_its_new_time_and_its_old_slot_is_free() {
    let db = TestDb::new().await;
    // Occurrence 1 (started 20 minutes ago) moved to start 50 minutes ago; it still spans now.
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.move_this(1, wall_at(&db.pool, -50).await).await;
    assert!(matches!(
        fx.state_at(-10).await,
        OccurrenceState::Open { .. }
    ));
    fx.join_ok(fx.attendee).await;

    // Occurrence 1 moved three hours later instead: its original slot no longer has an
    // occurrence, and a join there is allowed between occurrences.
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.move_this(1, wall_at(&db.pool, 160).await).await;
    assert_eq!(fx.state_at(-10).await, OccurrenceState::None);
    assert!(matches!(
        fx.state_at(170).await,
        OccurrenceState::Open { .. }
    ));
    fx.join_ok(fx.attendee).await;
    db.finish().await;
}

#[tokio::test]
async fn an_overrunning_session_stays_joinable_past_a_cancelled_next_occurrence() {
    let db = TestDb::new().await;
    // 25-hour occurrences overlap by an hour: occurrence 0 ended 60 minutes ago and
    // occurrence 1 (started 120 minutes ago) is cancelled.
    let fx = fixture(&db.pool, -1_560, 3, 1_500).await;
    fx.cancel_this(1).await;
    fx.set_live(-1_500).await;
    assert!(matches!(
        fx.state_at(-1_500).await,
        OccurrenceState::Open { .. }
    ));
    assert!(matches!(
        fx.state_at(-30).await,
        OccurrenceState::Cancelled { .. }
    ));
    fx.join_ok(fx.attendee).await;
    db.finish().await;
}

#[tokio::test]
async fn the_host_cannot_start_the_meeting_in_a_cancelled_occurrence() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.cancel_this(1).await;
    assert_occurrence_cancelled(&fx.join_err(fx.host).await);
    assert_eq!(fx.meeting_status().await, "idle");
    db.finish().await;
}

#[tokio::test]
async fn cancelling_a_live_sessions_occurrence_keeps_the_session_but_refuses_new_joins() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.join_ok(fx.host).await;
    fx.cancel_this(1).await;
    assert_occurrence_cancelled(&fx.join_err(fx.attendee).await);
    assert_eq!(fx.meeting_status().await, "live");
    db.finish().await;
}

#[tokio::test]
async fn a_session_started_before_a_cancelled_occurrence_is_refused_inside_it() {
    let db = TestDb::new().await;
    // Occurrence 1 starts in 10 minutes; the live session started 10 minutes ago, 20 minutes
    // before that occurrence (outside its early-join window).
    let fx = fixture(&db.pool, -1_430, 5, 60).await;
    fx.cancel_this(1).await;
    fx.set_live(-10).await;
    assert_eq!(fx.state_at(-10).await, OccurrenceState::None);
    assert!(matches!(
        fx.state_at(0).await,
        OccurrenceState::Cancelled { .. }
    ));
    assert_occurrence_cancelled(&fx.join_err(fx.attendee).await);
    db.finish().await;
}

#[tokio::test]
async fn a_moved_open_occurrence_wins_over_a_cancelled_slot() {
    let db = TestDb::new().await;
    // Occurrence 1 (current) is cancelled; occurrence 2 is moved to start in 10 minutes, so
    // its early-join window already covers now.
    let fx = fixture(&db.pool, -1_460, 4, 60).await;
    fx.cancel_this(1).await;
    fx.move_this(2, wall_at(&db.pool, 10).await).await;
    assert!(matches!(fx.state_at(0).await, OccurrenceState::Open { .. }));
    fx.join_ok(fx.attendee).await;
    db.finish().await;
}

#[tokio::test]
async fn cancel_this_and_following_answers_meeting_ended_in_the_old_slot() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.cancel_following(1).await;
    assert_eq!(fx.state_at(0).await, OccurrenceState::SeriesEnded);
    let err = fx.join_err(fx.attendee).await;
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    let api = ApiError::from(MeetingError::MeetingEnded);
    assert_eq!(api.code(), ErrorCode::MeetingEnded);
    assert_eq!(api.status(), 409);
    db.finish().await;
}

#[tokio::test]
async fn a_cancelled_master_answers_meeting_ended_even_when_the_meeting_was_not_ended() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    // Cancel the whole series through a service with no conference provisioner bound, so the
    // meeting itself is never ended.
    EventService::new(db.pool.clone())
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
    assert_ne!(fx.meeting_status().await, "ended");
    assert_eq!(fx.state_at(0).await, OccurrenceState::SeriesEnded);
    let err = fx.join_err(fx.attendee).await;
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn a_session_of_a_cancelled_occurrence_rejoins_when_another_occurrence_moved_to_now() {
    let db = TestDb::new().await;
    // Occurrence 1 ran from 70 to 10 minutes ago; its session started 60 minutes ago and the
    // occurrence was then cancelled. Occurrence 3 is moved to start in 10 minutes.
    let fx = fixture(&db.pool, -1_510, 4, 60).await;
    fx.cancel_this(1).await;
    fx.move_this(3, wall_at(&db.pool, 10).await).await;
    fx.set_live(-60).await;
    assert!(matches!(
        fx.state_at(-60).await,
        OccurrenceState::Cancelled { .. }
    ));
    assert!(matches!(fx.state_at(0).await, OccurrenceState::Open { .. }));
    fx.join_ok(fx.attendee).await;
    db.finish().await;
}

#[tokio::test]
async fn a_locked_meeting_in_a_cancelled_slot_answers_the_occurrence_error_first() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.cancel_this(1).await;
    fx.set_locked(true).await;
    assert_occurrence_cancelled(&fx.join_err(fx.attendee).await);
    db.finish().await;
}
