//! The occurrence join gate against PostgreSQL, with the real calendar implementation bound:
//! an occurrence whose meeting was turned off for that occurrence alone is skipped like a
//! between-occurrences join (the series meeting is not ended and stays joinable), later edits
//! of it do not touch the series roster, and a tombstone relinked by a later add still
//! refuses its slot.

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
/// Achilles meeting provisioned by the real provisioner.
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
    /// Turns the meeting off for one occurrence only; returns its exception row id.
    async fn drop_this_meeting(&self, index: usize) -> Uuid {
        let dropped = self
            .calendar
            .update(
                &self.calendar_caller,
                self.master_id,
                UpdateEvent {
                    edit_scope: Some("this".to_owned()),
                    instance_start: Some(self.keys[index].clone()),
                    conference: Some(None),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(dropped.conference, None);
        dropped.id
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

    async fn meeting_status(&self) -> String {
        sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
            .bind(self.meeting_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn meetings_for_event(&self, calendar_event_id: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE calendar_event_id = $1")
            .bind(calendar_event_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn participants(&self) -> Vec<(Uuid, Uuid, String)> {
        sqlx::query_as(
            "SELECT id, user_id, role FROM meeting_participants \
             WHERE meeting_id = $1 ORDER BY user_id ASC, id ASC",
        )
        .bind(self.meeting_id)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    async fn meeting_title(&self) -> String {
        sqlx::query_scalar("SELECT title FROM meetings WHERE id = $1")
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

async fn tombstone_meeting_id(pool: &PgPool, org: Uuid, master: Uuid) -> Uuid {
    let conf: Option<serde_json::Value> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org)
    .bind(master)
    .fetch_one(pool)
    .await
    .unwrap();
    conf.expect("tombstone conference")["meetingId"]
        .as_str()
        .unwrap()
        .parse::<Uuid>()
        .unwrap()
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
async fn join_in_the_slot_of_an_occurrence_without_a_meeting_is_allowed_and_meeting_not_ended() {
    let db = TestDb::new().await;
    // Occurrence 1 started 20 minutes ago and runs for 60; its meeting is turned off.
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let dropped_id = fx.drop_this_meeting(1).await;
    assert_eq!(fx.meetings_for_event(dropped_id).await, 0);
    assert_eq!(fx.meeting_status().await, "idle");
    assert_eq!(fx.state_at(-10).await, OccurrenceState::None);
    fx.join_ok(fx.attendee).await;
    fx.join_ok(fx.host).await;
    assert_ne!(fx.meeting_status().await, "ended");
    db.finish().await;
}

#[tokio::test]
async fn the_next_occurrence_is_joinable_after_one_without_a_meeting() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.drop_this_meeting(1).await;
    // Occurrence 2 is moved to start in 10 minutes, so its early-join window covers now
    // while the meeting-less occurrence 1 is the current one.
    fx.move_this(2, wall_at(&db.pool, 10).await).await;
    assert!(matches!(fx.state_at(0).await, OccurrenceState::Open { .. }));
    fx.join_ok(fx.attendee).await;
    assert_ne!(fx.meeting_status().await, "ended");
    db.finish().await;
}

#[tokio::test]
async fn a_dropped_then_cancelled_occurrence_slot_stays_joinable() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    fx.drop_this_meeting(1).await;
    fx.cancel_this(1).await;
    // The cancelled occurrence had no meeting, so cancelling it does not make the
    // series meeting stricter.
    assert_eq!(fx.state_at(-10).await, OccurrenceState::None);
    fx.join_ok(fx.attendee).await;
    fx.join_ok(fx.host).await;
    assert_ne!(fx.meeting_status().await, "ended");
    db.finish().await;
}

#[tokio::test]
async fn a_tombstone_relinked_by_a_later_add_still_refuses_its_slot() {
    let db = TestDb::new().await;
    let mut fx = fixture(&db.pool, -1_460, 5, 60).await;
    let first_meeting = fx.meeting_id;
    fx.cancel_this(1).await;

    // Unlinking the whole series ends the first meeting; the tombstone keeps naming it.
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        tombstone_meeting_id(&fx.pool, fx.org, fx.master_id).await,
        first_meeting
    );

    // Adding again provisions a new meeting and relinks the tombstone to it.
    let relinked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let new_meeting: Uuid = relinked.conference.expect("relinked")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(new_meeting, first_meeting);
    fx.meeting_id = new_meeting;
    assert_eq!(
        tombstone_meeting_id(&fx.pool, fx.org, fx.master_id).await,
        new_meeting
    );

    assert!(matches!(
        fx.state_at(-10).await,
        OccurrenceState::Cancelled { .. }
    ));
    assert_occurrence_cancelled(&fx.join_err(fx.attendee).await);
    assert_occurrence_cancelled(&fx.join_err(fx.host).await);
    assert_eq!(fx.meeting_status().await, "idle");
    db.finish().await;
}

#[tokio::test]
async fn later_edits_of_a_dropped_occurrence_leave_the_series_roster_unchanged() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 3, 60).await;
    let participants_before = fx.participants().await;
    let title_before = fx.meeting_title().await;
    let master_attendees_before: Vec<Uuid> = fx
        .calendar
        .get(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap()
        .attendees
        .iter()
        .map(|a| a.user_id)
        .collect();

    let dropped_id = fx.drop_this_meeting(1).await;
    assert_eq!(fx.participants().await, participants_before);

    // Title edit of the dropped occurrence.
    fx.calendar
        .update(
            &fx.calendar_caller,
            dropped_id,
            UpdateEvent {
                title: Some(Some("Changed occurrence".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(fx.participants().await, participants_before);
    assert_eq!(fx.meeting_title().await, title_before);
    assert_eq!(fx.meetings_for_event(dropped_id).await, 0);

    // Time edit of the dropped occurrence, addressed through the master.
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[1].clone()),
                start_local: Some(Some(wall_at(&db.pool, -10).await)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(fx.participants().await, participants_before);
    assert_eq!(fx.meeting_title().await, title_before);
    assert_eq!(fx.meetings_for_event(dropped_id).await, 0);

    // Attendee edit of the dropped occurrence adds nobody to the series roster.
    let outsider = insert_member(&db.pool, fx.org, "Outsider", OrgRole::Member).await;
    let edited = fx
        .calendar
        .update(
            &fx.calendar_caller,
            dropped_id,
            UpdateEvent {
                attendee_ids: Some(Some(vec![fx.attendee.to_string(), outsider.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(edited.conference, None);
    assert_eq!(fx.participants().await, participants_before);
    assert_eq!(fx.meeting_title().await, title_before);
    assert_eq!(fx.meetings_for_event(dropped_id).await, 0);

    let master_after = fx
        .calendar
        .get(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let master_attendees_after: Vec<Uuid> =
        master_after.attendees.iter().map(|a| a.user_id).collect();
    assert_eq!(master_attendees_after, master_attendees_before);
    assert!(master_after.conference.is_some());
    db.finish().await;
}
