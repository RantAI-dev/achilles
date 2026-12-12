//! A person invited to one occurrence joins the series meeting (union roster, D4-D8):
//! writes to any occurrence recompute the meeting roster after commit, and a late or
//! post-cancel sync never evicts or revives anyone.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{MembershipHook, OrgRole};
use achilles_calendar::events::EditTarget;
use achilles_calendar::{
    CreateEvent, EventService, PgConferenceSeries, PgLinkedMeetingReader, UpdateEvent,
};
use achilles_core::meetings::{
    BoxFuture, CalendarNotice, ConferenceError, ConferenceLink, ConferenceProvisioner,
    ProvisionConferenceRequest,
};
use achilles_meetings::{
    MediaPlane, MeetingError, MeetingsConferenceProvisioner, MeetingsMembershipHook,
    PgMeetingOpenCheck,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, PgPermissionService, Relation, Subject,
    SubjectType,
};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

use super::occurrence_join::{Fixture, fixture, series_times};
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

const WEB_ORIGIN: &str = "https://work.example.test";

fn real_provisioner(pool: &PgPool) -> Arc<dyn ConferenceProvisioner> {
    Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    )
}

/// The unbound provisioner, kept where a test calls the port directly with a
/// pushed title and roster the calendar does not hold.
fn unbound_provisioner(pool: &PgPool) -> Arc<dyn ConferenceProvisioner> {
    Arc::new(MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN))
}

async fn invite(fx: &Fixture, index: usize, attendees: &[Uuid]) {
    let ids: Vec<String> = attendees.iter().map(Uuid::to_string).collect();
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[index].clone()),
                attendee_ids: Some(Some(ids)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
}

async fn participants(fx: &Fixture) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT user_id FROM meeting_participants WHERE meeting_id = $1 ORDER BY user_id ASC",
    )
    .bind(fx.meeting_id)
    .fetch_all(&fx.pool)
    .await
    .unwrap()
}

async fn has_tuple(pool: &PgPool, org: Uuid, user: Uuid, role: OrgRole, meeting: Uuid) -> bool {
    let kind = if role == OrgRole::Guest {
        SubjectType::Guest
    } else {
        SubjectType::User
    };
    PgPermissionService::new(pool.clone())
        .check(
            OrgId::new(org).unwrap(),
            &Subject::new(kind, user).unwrap(),
            &Relation::new("participant").unwrap(),
            &ObjectRef::new(ObjectType::new("meeting").unwrap(), meeting).unwrap(),
        )
        .await
        .unwrap()
}

async fn join_as(fx: &Fixture, user: Uuid, role: OrgRole) -> Result<(), MeetingError> {
    fx.svc
        .join_meeting(&caller(fx.org, user, role), fx.meeting_id)
        .await
        .map(|_| ())
}

async fn pending_remove_jobs(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'meetings.remove_participant' AND status = 'pending'",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn invited_to_one_occurrence_joins_and_a_person_never_invited_gets_not_found() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    let outsider = insert_member(&fx.pool, fx.org, "Outsider", OrgRole::Member).await;

    invite(&fx, 1, &[fx.attendee, person]).await;

    assert!(participants(&fx).await.contains(&person));
    join_as(&fx, person, OrgRole::Member).await.unwrap();
    let listed = fx
        .svc
        .list_meetings(&caller(fx.org, person, OrgRole::Member), None, None)
        .await
        .unwrap();
    assert!(listed.data.iter().any(|m| m.id == fx.meeting_id));
    let err = join_as(&fx, outsider, OrgRole::Member).await.unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn a_guest_of_the_org_invited_to_one_occurrence_joins() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let guest = insert_member(&fx.pool, fx.org, "Guest", OrgRole::Guest).await;

    invite(&fx, 1, &[fx.attendee, guest]).await;

    assert!(participants(&fx).await.contains(&guest));
    assert!(has_tuple(&fx.pool, fx.org, guest, OrgRole::Guest, fx.meeting_id).await);
    join_as(&fx, guest, OrgRole::Guest).await.unwrap();
    db.finish().await;
}

// Losing the last invitation removes the participant row and the tuple, idle here.
#[tokio::test]
async fn removed_from_the_only_occurrence_is_refused_and_the_rows_are_gone() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    assert!(participants(&fx).await.contains(&person));

    invite(&fx, 1, &[fx.attendee]).await;

    assert!(!participants(&fx).await.contains(&person));
    assert!(!has_tuple(&fx.pool, fx.org, person, OrgRole::Member, fx.meeting_id).await);
    let err = join_as(&fx, person, OrgRole::Member).await.unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn cancelling_the_only_inviting_occurrence_removes_the_person() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    assert!(participants(&fx).await.contains(&person));

    fx.cancel_this(1).await;

    assert!(!participants(&fx).await.contains(&person));
    assert!(!has_tuple(&fx.pool, fx.org, person, OrgRole::Member, fx.meeting_id).await);
    let err = join_as(&fx, person, OrgRole::Member).await.unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    assert_eq!(fx.meeting_status().await, "idle");
    db.finish().await;
}

#[tokio::test]
async fn invited_to_two_occurrences_removed_from_one_still_joins() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    invite(&fx, 2, &[fx.attendee, person]).await;

    invite(&fx, 1, &[fx.attendee]).await;

    assert!(participants(&fx).await.contains(&person));
    join_as(&fx, person, OrgRole::Member).await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_master_attendee_removed_from_one_occurrence_is_unaffected() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    // fx.attendee is on the master; invite them to occurrence 1 alone, then remove them there.
    invite(&fx, 1, &[fx.attendee]).await;
    invite(&fx, 1, &[]).await;

    assert!(participants(&fx).await.contains(&fx.attendee));
    join_as(&fx, fx.attendee, OrgRole::Member).await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn an_all_edit_resetting_the_occurrence_removes_the_person() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    assert!(participants(&fx).await.contains(&person));

    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Renamed series".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    assert!(!participants(&fx).await.contains(&person));
    let err = join_as(&fx, person, OrgRole::Member).await.unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn a_following_edit_resetting_the_occurrence_removes_the_person_from_the_old_series() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 2, &[fx.attendee, person]).await;
    assert!(participants(&fx).await.contains(&person));

    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(fx.keys[1].clone()),
                title: Some(Some("Tail series".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    assert!(!participants(&fx).await.contains(&person));
    db.finish().await;
}

#[tokio::test]
async fn a_following_cancel_resetting_the_occurrence_removes_the_person() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 2, &[fx.attendee, person]).await;
    assert!(participants(&fx).await.contains(&person));

    fx.calendar
        .cancel_scoped(
            &fx.calendar_caller,
            fx.master_id,
            EditTarget {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(fx.keys[1].clone()),
            },
        )
        .await
        .unwrap();

    assert!(!participants(&fx).await.contains(&person));
    db.finish().await;
}

#[tokio::test]
async fn removing_the_last_invitation_from_a_live_meeting_evicts_only_that_person() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    join_as(&fx, person, OrgRole::Member).await.unwrap();
    join_as(&fx, fx.host, OrgRole::Member).await.unwrap();
    sqlx::query(
        "UPDATE meeting_participants SET livekit_sid = $3, connected_at = now() \
         WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(fx.meeting_id)
    .bind(person)
    .bind(format!("PA_{person}"))
    .execute(&fx.pool)
    .await
    .unwrap();
    let person_row: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(fx.meeting_id)
    .bind(person)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    let jobs_before = pending_remove_jobs(&fx.pool, fx.org).await;

    invite(&fx, 1, &[fx.attendee]).await;

    let remaining = participants(&fx).await;
    assert!(!remaining.contains(&person));
    assert!(remaining.contains(&fx.host));
    assert!(remaining.contains(&fx.attendee));
    assert!(!has_tuple(&fx.pool, fx.org, person, OrgRole::Member, fx.meeting_id).await);
    assert_eq!(pending_remove_jobs(&fx.pool, fx.org).await, jobs_before + 1);
    let identity: String = sqlx::query_scalar(
        "SELECT payload->>'identity' FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'meetings.remove_participant' AND status = 'pending' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(fx.org)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(identity, person_row.hyphenated().to_string());
    assert_eq!(fx.meeting_status().await, "live");
    db.finish().await;
}

#[tokio::test]
async fn whole_cancel_of_a_live_series_keeps_roster_and_a_late_sync_changes_nothing() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    join_as(&fx, fx.host, OrgRole::Member).await.unwrap();
    assert_eq!(fx.meeting_status().await, "live");
    let jobs_before = pending_remove_jobs(&fx.pool, fx.org).await;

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

    // event_cancelled on a live meeting only stamps it: the roster runs on untouched.
    assert!(participants(&fx).await.contains(&person));
    let cancelled_at: Option<String> = sqlx::query_scalar(
        "SELECT to_char(cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM meetings WHERE id = $1",
    )
    .bind(fx.meeting_id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert!(cancelled_at.is_some());
    assert_eq!(fx.meeting_status().await, "live");

    // A sync that arrives after the cancel (with a roster excluding the person) revives
    // and evicts nobody (D7 cancelled_at rule, D13).
    real_provisioner(&fx.pool)
        .sync_roster(
            fx.meeting_id,
            ProvisionConferenceRequest {
                org_id: fx.org,
                host_user_id: fx.host,
                calendar_event_id: fx.master_id,
                title: "Rotation handover".to_owned(),
                attendee_user_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    assert!(participants(&fx).await.contains(&person));
    assert!(participants(&fx).await.contains(&fx.attendee));
    assert_eq!(pending_remove_jobs(&fx.pool, fx.org).await, jobs_before);
    db.finish().await;
}

// D8 healing: a lost participant row comes back on the next field edit of the series.
#[tokio::test]
async fn a_deleted_participant_row_is_healed_by_the_next_field_edit_only() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    let exception_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND recurrence_instance_start IS NOT NULL \
           AND cancelled_at IS NULL",
    )
    .bind(fx.org)
    .bind(fx.master_id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();

    sqlx::query("DELETE FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2")
        .bind(fx.meeting_id)
        .bind(person)
        .execute(&fx.pool)
        .await
        .unwrap();
    assert!(!participants(&fx).await.contains(&person));

    // A no-op patch sends nothing, so the row stays gone.
    fx.calendar
        .update(
            &fx.calendar_caller,
            exception_id,
            UpdateEvent {
                title: Some(Some("Rotation handover".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(!participants(&fx).await.contains(&person));

    // Any field edit of the series heals it because the union differs from the master.
    let edited = fx
        .calendar
        .update(
            &fx.calendar_caller,
            exception_id,
            UpdateEvent {
                description: Some(Some("Bring the notes".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(edited.id, exception_id);
    assert!(participants(&fx).await.contains(&person));
    assert!(has_tuple(&fx.pool, fx.org, person, OrgRole::Member, fx.meeting_id).await);
    join_as(&fx, person, OrgRole::Member).await.unwrap();
    db.finish().await;
}

fn sync_request(
    fx: &Fixture,
    org: Uuid,
    event: Uuid,
    attendees: &[Uuid],
) -> ProvisionConferenceRequest {
    ProvisionConferenceRequest {
        org_id: org,
        host_user_id: fx.host,
        calendar_event_id: event,
        title: "Rotation handover".to_owned(),
        attendee_user_ids: attendees.to_vec(),
    }
}

#[tokio::test]
async fn sync_roster_on_missing_ended_other_org_or_wrong_event_meeting_changes_nothing() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let port = unbound_provisioner(&fx.pool);
    let before = participants(&fx).await;
    let count_before: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();

    // Missing meeting: creates nothing.
    let missing = Uuid::now_v7();
    port.sync_roster(missing, sync_request(&fx, fx.org, Uuid::now_v7(), &[]))
        .await
        .unwrap();
    // Wrong event for this meeting.
    port.sync_roster(
        fx.meeting_id,
        sync_request(&fx, fx.org, Uuid::now_v7(), &[]),
    )
    .await
    .unwrap();
    // Other org.
    port.sync_roster(
        fx.meeting_id,
        sync_request(&fx, Uuid::now_v7(), fx.master_id, &[]),
    )
    .await
    .unwrap();
    assert_eq!(participants(&fx).await, before);
    let count_after: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(count_after, count_before);

    // Ended meeting: roster unchanged.
    port.cancel(fx.org, fx.meeting_id).await.unwrap();
    assert_eq!(fx.meeting_status().await, "ended");
    port.sync_roster(fx.meeting_id, sync_request(&fx, fx.org, fx.master_id, &[]))
        .await
        .unwrap();
    assert_eq!(participants(&fx).await, before);
    db.finish().await;
}

#[tokio::test]
async fn sync_roster_works_when_the_organizer_is_now_a_guest() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let port = unbound_provisioner(&fx.pool);
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(fx.org)
        .bind(fx.host)
        .execute(&fx.pool)
        .await
        .unwrap();

    let mut req = sync_request(&fx, fx.org, fx.master_id, &[]);
    req.title = "Guest organizer sync".to_owned();
    port.sync_roster(fx.meeting_id, req).await.unwrap();

    let title: String = sqlx::query_scalar("SELECT title FROM meetings WHERE id = $1")
        .bind(fx.meeting_id)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(title, "Guest organizer sync");
    assert_eq!(participants(&fx).await, vec![fx.host]);
    db.finish().await;
}

async fn series_without_meeting(pool: &PgPool, base_offset_min: i32, count: usize) -> Fixture {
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
    let calendar = EventService::new(pool.clone())
        .with_conference(real_provisioner(pool))
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()));
    let master = calendar
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Rotation handover".to_owned(),
                attendee_ids: Some(vec![attendee.to_string()]),
                is_all_day: Some(false),
                start_local: Some(times[0].0.clone()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                rrule: Some(format!("FREQ=DAILY;COUNT={count}")),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let port = Arc::new(PgConferenceSeries::new(pool.clone()));
    let media = FakeMediaPlane::new();
    let svc =
        make_service(pool.clone(), Some(media as Arc<dyn MediaPlane>)).with_series(port.clone());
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
        meeting_id: Uuid::nil(),
        keys: times.into_iter().map(|(_, key)| key).collect(),
    }
}

#[tokio::test]
async fn first_add_puts_occurrence_invitees_on_the_roster_and_repeated_add_keeps_them() {
    let db = TestDb::new().await;
    let mut fx = series_without_meeting(&db.pool, -1_460, 5).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;

    let linked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    fx.meeting_id = linked.conference.expect("linked")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(participants(&fx).await.contains(&person));
    join_as(&fx, person, OrgRole::Member).await.unwrap();

    let relinked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let again: Uuid = relinked.conference.expect("relinked")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(again, fx.meeting_id);
    assert!(participants(&fx).await.contains(&person));
    assert!(has_tuple(&fx.pool, fx.org, person, OrgRole::Member, fx.meeting_id).await);
    db.finish().await;
}

/// Pauses the first `sync_roster` until released, after recording it, so a second
/// committed edit can land between the first edit's commit and its sync.
struct PausingProvisioner {
    inner: Arc<dyn ConferenceProvisioner>,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    paused_once: Mutex<bool>,
    sync_requests: Mutex<Vec<ProvisionConferenceRequest>>,
}

impl ConferenceProvisioner for PausingProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        self.inner.provision(request)
    }

    fn cancel<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.cancel(org_id, meeting_id)
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.event_cancelled(org_id, meeting_id)
    }

    fn deliver<'a>(
        &'a self,
        org_id: Uuid,
        notice: CalendarNotice,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.deliver(org_id, notice)
    }

    fn delivers(&self) -> bool {
        self.inner.delivers()
    }

    fn sync_roster<'a>(
        &'a self,
        meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            self.sync_requests.lock().unwrap().push(request.clone());
            let first = {
                let mut done = self.paused_once.lock().unwrap();
                let was = *done;
                *done = true;
                was
            };
            if !first {
                self.entered.notify_one();
                // Bounded so a test that fails before releasing unwinds instead of hanging.
                let _ =
                    tokio::time::timeout(Duration::from_secs(30), self.release.notified()).await;
            }
            self.inner.sync_roster(meeting_id, request).await
        })
    }
}

#[tokio::test]
async fn two_concurrent_edits_converge_on_the_last_committed_roster() {
    let db = TestDb::new().await;
    let mut fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person_a = insert_member(&fx.pool, fx.org, "Person A", OrgRole::Member).await;
    let person_b = insert_member(&fx.pool, fx.org, "Person B", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person_a]).await;
    assert!(participants(&fx).await.contains(&person_a));

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let pausing = Arc::new(PausingProvisioner {
        inner: real_provisioner(&fx.pool),
        entered: entered.clone(),
        release: release.clone(),
        paused_once: Mutex::new(false),
        sync_requests: Mutex::new(Vec::new()),
    });
    fx.calendar = EventService::new(fx.pool.clone())
        .with_conference(pausing.clone() as Arc<dyn ConferenceProvisioner>)
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()));

    // First edit removes A and pauses in its post-commit sync, before the port applies it.
    let svc1 = fx.calendar.clone();
    let caller1 = fx.calendar_caller.clone();
    let master1 = fx.master_id;
    let key1 = fx.keys[1].clone();
    let attendee = fx.attendee;
    let first_edit = tokio::spawn(async move {
        svc1.update(
            &caller1,
            master1,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(key1),
                attendee_ids: Some(Some(vec![attendee.to_string()])),
                ..Default::default()
            },
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("first sync entered");

    // Second edit commits after the first and syncs straight through.
    tokio::time::timeout(
        Duration::from_secs(20),
        invite(&fx, 2, &[fx.attendee, person_b]),
    )
    .await
    .expect("second edit finished while the first sync is paused");
    assert!(participants(&fx).await.contains(&person_b));

    release.notify_one();
    tokio::time::timeout(Duration::from_secs(20), first_edit)
        .await
        .expect("first edit finished")
        .unwrap()
        .unwrap();

    let remaining = participants(&fx).await;
    assert!(!remaining.contains(&person_a), "got {remaining:?}");
    assert!(remaining.contains(&person_b), "got {remaining:?}");
    assert!(remaining.contains(&fx.attendee), "got {remaining:?}");
    let calls = pausing.sync_requests.lock().unwrap().clone();
    assert!(calls.len() >= 3, "sync calls: {:?}", calls.len());
    let last = calls.last().unwrap();
    assert!(last.attendee_user_ids.contains(&person_b));
    assert!(!last.attendee_user_ids.contains(&person_a));
    join_as(&fx, person_b, OrgRole::Member).await.unwrap();
    db.finish().await;
}

/// Waits until a backend other than the excluded ones blocks on `holder_pid`, read from
/// `pg_blocking_pids`, so lock ordering is observed rather than timed.
async fn wait_for_blocked(
    observer: &mut PgConnection,
    holder_pid: i32,
    exclude: &[i32],
    what: &str,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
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
            "timed out waiting for {what}; lock waits: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

// The sync locks org_members before the meeting, as deactivation does, so the two
// cannot deadlock: the sync queues on the membership row and resumes after it.
#[tokio::test]
async fn sync_roster_racing_a_deactivation_of_the_same_member_does_not_deadlock() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    invite(&fx, 1, &[fx.attendee, person]).await;
    join_as(&fx, person, OrgRole::Member).await.unwrap();
    sqlx::query(
        "UPDATE meeting_participants SET livekit_sid = $3, connected_at = now() \
         WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(fx.meeting_id)
    .bind(person)
    .bind(format!("PA_{person}"))
    .execute(&fx.pool)
    .await
    .unwrap();

    // A deactivation transaction takes the membership row first, then (through the
    // meetings hook) the meeting and participant rows.
    let mut txd = fx.pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *txd)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE")
        .bind(fx.org)
        .bind(person)
        .execute(&mut *txd)
        .await
        .unwrap();
    let mut observer = fx.pool.acquire().await.unwrap();
    let observer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *observer)
        .await
        .unwrap();

    let port = real_provisioner(&fx.pool);
    let sync_req = sync_request(&fx, fx.org, fx.master_id, &[fx.attendee, person]);
    let meeting_id = fx.meeting_id;
    let sync_task = tokio::spawn(async move { port.sync_roster(meeting_id, sync_req).await });
    wait_for_blocked(
        &mut observer,
        holder_pid,
        &[holder_pid, observer_pid],
        "the sync to queue on the membership row",
    )
    .await;

    sqlx::query(
        "UPDATE org_members SET deactivated_at = now(), updated_at = now() \
         WHERE org_id = $1 AND user_id = $2",
    )
    .bind(fx.org)
    .bind(person)
    .execute(&mut *txd)
    .await
    .unwrap();
    MeetingsMembershipHook::default()
        .membership_changed(&mut txd, fx.org, person, false)
        .await
        .unwrap();
    txd.commit().await.expect("deactivation must not deadlock");

    let synced = tokio::time::timeout(Duration::from_secs(20), sync_task)
        .await
        .expect("sync finished")
        .unwrap();
    synced.expect("sync must not deadlock");
    assert!(!participants(&fx).await.contains(&person));
    assert!(participants(&fx).await.contains(&fx.attendee));
    drop(observer);
    db.finish().await;
}
