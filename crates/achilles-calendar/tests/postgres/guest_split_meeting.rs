//! A guest organizer splitting a series that carries an Achilles meeting: a `following`
//! edit after the first occurrence that keeps the link would start a new meeting for the
//! new series after the commit, and a guest cannot host it, so the edit is refused before
//! anything is written. Dropping the link, turning the event `ooo` or switching provider
//! passes, as do the edits that keep the same meeting.

use std::sync::Arc;

use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, EventService, UpdateEvent,
};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::guest_edit_support::{
    assert_no_blocked_audit, assert_one_blocked_audit, demote_to_guest, events_snapshot, member,
    room, slots,
};
use super::occurrence_conference::member as occ_member;
use super::occurrence_conference::{
    FakeProvisioner, OCC, ProvisionCall, conf_of, linked_series, meeting_id_of, row_conference,
};
use super::pg::TestDb;
use super::setup_org_and_users;

const REQUEST_ID: &str = "req-guest-split";

struct LinkedGuest {
    org_id: Uuid,
    master_id: Uuid,
    master_conf: Value,
    meeting_id: Uuid,
    attendee_id: Uuid,
    guest: Caller,
    fake: Arc<FakeProvisioner>,
    svc: EventService,
}

/// A weekly series with its Achilles meeting linked, organized by a member who is then
/// demoted to guest. The fake provisioner's log is cleared, so each test sees only the
/// calls its own edit makes.
async fn linked_guest_series(db: &TestDb) -> LinkedGuest {
    let (org_id, _owner, _guest) = setup_org_and_users(&db.pool).await;
    let organizer = member(&db.pool, org_id).await;
    let attendee = occ_member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, meeting_id) =
        linked_series(&svc, &organizer, vec![attendee.user_id.to_string()]).await;
    let guest = demote_to_guest(&db.pool, &organizer, REQUEST_ID).await;
    fake.clear_calls();
    LinkedGuest {
        org_id,
        master_id: master.id,
        master_conf,
        meeting_id,
        attendee_id: attendee.user_id,
        guest,
        fake,
        svc,
    }
}

fn following(at: usize, title: &str) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("following".to_owned()),
        instance_start: Some(OCC[at].to_owned()),
        title: Some(Some(title.to_owned())),
        ..Default::default()
    }
}

fn assert_no_provision_for(fake: &FakeProvisioner, event_id: Uuid) {
    assert!(
        fake.calls().iter().all(|call| !matches!(
            call,
            ProvisionCall::Provision(req) if req.calendar_event_id == event_id
        )),
        "no meeting may be provisioned for {event_id}, got {:?}",
        fake.calls()
    );
}

/// Every row the refusal must leave alone, as row JSON: events, attendees, per-occurrence
/// answers, room holds, scheduled jobs and audit rows.
#[derive(Debug, PartialEq)]
struct FullSnapshot {
    events: Vec<String>,
    attendees: Vec<String>,
    instance_rsvps: Vec<String>,
    slots: Vec<(String, Option<String>, String, String)>,
    jobs: Vec<String>,
    audit: Vec<String>,
}

async fn snapshot(pool: &PgPool, org_id: Uuid) -> FullSnapshot {
    FullSnapshot {
        events: sqlx::query_scalar(
            "SELECT row_to_json(t)::text FROM calendar_events t \
             WHERE org_id = $1 ORDER BY id",
        )
        .bind(org_id)
        .fetch_all(pool)
        .await
        .unwrap(),
        attendees: sqlx::query_scalar(
            "SELECT row_to_json(t)::text FROM calendar_event_attendees t \
             WHERE org_id = $1 ORDER BY event_id, user_id",
        )
        .bind(org_id)
        .fetch_all(pool)
        .await
        .unwrap(),
        instance_rsvps: sqlx::query_scalar(
            "SELECT row_to_json(t)::text FROM calendar_event_instance_rsvps t \
             WHERE org_id = $1 ORDER BY event_id, instance_start, user_id",
        )
        .bind(org_id)
        .fetch_all(pool)
        .await
        .unwrap(),
        slots: slots(pool, org_id).await,
        jobs: sqlx::query_scalar(
            "SELECT row_to_json(t)::text FROM scheduled_jobs t \
             WHERE org_id = $1 ORDER BY id",
        )
        .bind(org_id)
        .fetch_all(pool)
        .await
        .unwrap(),
        audit: sqlx::query_scalar(
            "SELECT row_to_json(t)::text FROM audit_logs t \
             WHERE org_id = $1 ORDER BY id",
        )
        .bind(org_id)
        .fetch_all(pool)
        .await
        .unwrap(),
    }
}

fn assert_guest_cannot_host(result: Result<achilles_calendar::CalendarEvent, CalendarError>) {
    let err = result.expect_err("the guest split keeping the link must be refused");
    assert!(
        matches!(err, CalendarError::GuestCannotHostMeeting),
        "expected GuestCannotHostMeeting, got {err:?}"
    );
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::PermissionDenied);
    assert_eq!(api.status(), 403);
}

#[tokio::test]
async fn guest_split_keeping_the_link_is_refused_and_writes_nothing() {
    let db = TestDb::new().await;
    let fx = linked_guest_series(&db).await;
    // One per-occurrence answer stands before the edit, so the snapshot covers it.
    sqlx::query(
        "INSERT INTO calendar_event_instance_rsvps \
         (id, org_id, event_id, instance_start, user_id, rsvp) \
         VALUES ($1, $2, $3, $4::timestamptz, $5, 'tentative')",
    )
    .bind(Uuid::now_v7())
    .bind(fx.org_id)
    .bind(fx.master_id)
    .bind(OCC[3])
    .bind(fx.attendee_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let before = snapshot(&db.pool, fx.org_id).await;
    assert_eq!(before.instance_rsvps.len(), 1);

    // The link is omitted, so the patch keeps it.
    let omitted = fx
        .svc
        .update(&fx.guest, fx.master_id, following(2, "Part two"))
        .await;
    assert_guest_cannot_host(omitted);
    assert_eq!(snapshot(&db.pool, fx.org_id).await, before);
    assert!(
        fx.fake.calls().is_empty(),
        "nothing may be provisioned: {:?}",
        fx.fake.calls()
    );
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    assert_eq!(
        row_conference(&db.pool, fx.org_id, fx.master_id).await,
        Some(fx.master_conf.clone())
    );
    assert_eq!(
        meeting_id_of(&row_conference(&db.pool, fx.org_id, fx.master_id).await),
        fx.meeting_id
    );

    // The link is echoed back unchanged: still a split that would start a meeting.
    let mut echoed = following(2, "Part two");
    echoed.conference = Some(Some(fx.master_conf.clone()));
    let echoed = fx.svc.update(&fx.guest, fx.master_id, echoed).await;
    assert_guest_cannot_host(echoed);
    assert_eq!(snapshot(&db.pool, fx.org_id).await, before);
    assert!(
        fx.fake.calls().is_empty(),
        "nothing may be provisioned: {:?}",
        fx.fake.calls()
    );
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_split_with_conference_null_passes_and_starts_no_meeting() {
    let db = TestDb::new().await;
    let fx = linked_guest_series(&db).await;
    let mut patch = following(2, "Part two");
    patch.conference = Some(None);
    let ev = fx.svc.update(&fx.guest, fx.master_id, patch).await.unwrap();
    assert_ne!(ev.id, fx.master_id, "following splits into a new series");
    assert_eq!(ev.conference, None);
    assert_eq!(
        conf_of(&fx.svc, &fx.guest, fx.master_id).await,
        Some(fx.master_conf.clone())
    );
    assert_no_provision_for(&fx.fake, ev.id);
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_split_turning_the_event_ooo_passes_and_starts_no_meeting() {
    let db = TestDb::new().await;
    let fx = linked_guest_series(&db).await;
    let mut patch = following(2, "Part two");
    patch.kind = Some(Some("ooo".to_owned()));
    patch.show_as = Some(Some("ooo".to_owned()));
    let ev = fx.svc.update(&fx.guest, fx.master_id, patch).await.unwrap();
    assert_ne!(ev.id, fx.master_id, "following splits into a new series");
    assert_eq!(ev.kind, "ooo");
    assert_eq!(ev.conference, None);
    assert_eq!(
        conf_of(&fx.svc, &fx.guest, fx.master_id).await,
        Some(fx.master_conf.clone())
    );
    assert_no_provision_for(&fx.fake, ev.id);
    db.finish().await;
}

#[tokio::test]
async fn guest_split_with_another_providers_link_passes() {
    let db = TestDb::new().await;
    let fx = linked_guest_series(&db).await;
    let zoom = json!({ "provider": "zoom", "url": "https://zoom.example.test/j/123" });
    let mut patch = following(2, "Part two");
    patch.conference = Some(Some(zoom.clone()));
    let ev = fx.svc.update(&fx.guest, fx.master_id, patch).await.unwrap();
    assert_ne!(ev.id, fx.master_id, "following splits into a new series");
    assert_eq!(ev.conference, Some(zoom));
    assert_eq!(
        conf_of(&fx.svc, &fx.guest, fx.master_id).await,
        Some(fx.master_conf.clone())
    );
    assert_no_provision_for(&fx.fake, ev.id);
    db.finish().await;
}

#[tokio::test]
async fn guest_split_of_a_series_without_a_meeting_passes() {
    let db = TestDb::new().await;
    let (org_id, _owner, _guest) = setup_org_and_users(&db.pool).await;
    let organizer = member(&db.pool, org_id).await;
    let attendee = occ_member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let master = svc
        .create(
            &organizer,
            CreateEvent {
                title: "Weekly sync".to_owned(),
                attendee_ids: Some(vec![attendee.user_id.to_string()]),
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
    let guest = demote_to_guest(&db.pool, &organizer, REQUEST_ID).await;
    let ev = svc
        .update(&guest, master.id, following(2, "Part two"))
        .await
        .unwrap();
    assert_ne!(ev.id, master.id, "following splits into a new series");
    assert_eq!(ev.conference, None);
    assert!(
        fake.calls().is_empty(),
        "no meeting exists to start: {:?}",
        fake.calls()
    );
    db.finish().await;
}

#[tokio::test]
async fn guest_this_all_and_first_following_edits_keep_the_same_meeting() {
    let db = TestDb::new().await;
    let fx = linked_guest_series(&db).await;

    let this_ev = fx
        .svc
        .update(
            &fx.guest,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(OCC[1].to_owned()),
                title: Some(Some("Only this one".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(this_ev.conference, Some(fx.master_conf.clone()));
    assert_eq!(
        conf_of(&fx.svc, &fx.guest, fx.master_id).await,
        Some(fx.master_conf.clone())
    );
    assert!(
        fx.fake.calls().is_empty(),
        "a this edit starts no meeting: {:?}",
        fx.fake.calls()
    );

    let all_ev = fx
        .svc
        .update(
            &fx.guest,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Retitled series".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(all_ev.id, fx.master_id);
    assert_eq!(all_ev.conference, Some(fx.master_conf.clone()));
    // The reset exception syncs the one meeting; no meeting starts for another event.
    assert!(
        fx.fake.calls().iter().all(|call| !matches!(
            call,
            ProvisionCall::Provision(req) if req.calendar_event_id != fx.master_id
        )),
        "an all edit starts no new meeting: {:?}",
        fx.fake.calls()
    );

    let first_ev = fx
        .svc
        .update(
            &fx.guest,
            fx.master_id,
            following(0, "Retitled from the first"),
        )
        .await
        .unwrap();
    assert_eq!(
        first_ev.id, fx.master_id,
        "following at the first occurrence edits in place"
    );
    assert_eq!(first_ev.conference, Some(fx.master_conf.clone()));
    assert_eq!(meeting_id_of(&first_ev.conference), fx.meeting_id);
    db.finish().await;
}

#[tokio::test]
async fn guest_split_that_changes_nothing_passes_with_the_series() {
    let db = TestDb::new().await;
    let fx = linked_guest_series(&db).await;
    let before = snapshot(&db.pool, fx.org_id).await;
    let ev = fx
        .svc
        .update(
            &fx.guest,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(OCC[2].to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(ev.id, fx.master_id);
    assert_eq!(ev.title, "Weekly sync");
    assert_eq!(ev.conference, Some(fx.master_conf.clone()));
    assert_eq!(snapshot(&db.pool, fx.org_id).await, before);
    assert!(
        fx.fake.calls().is_empty(),
        "a no-op starts no meeting: {:?}",
        fx.fake.calls()
    );
    db.finish().await;
}

#[tokio::test]
async fn guest_split_room_refusal_still_comes_first_and_is_audited_once() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner, "Room A").await;
    let organizer = member(&db.pool, org_id).await;
    let attendee = occ_member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let master = svc
        .create(
            &organizer,
            CreateEvent {
                title: "Weekly sync".to_owned(),
                room_id: Some(room_id.to_string()),
                attendee_ids: Some(vec![attendee.user_id.to_string()]),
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
    svc.add_conference(&organizer, master.id).await.unwrap();
    let guest = demote_to_guest(&db.pool, &organizer, REQUEST_ID).await;
    fake.clear_calls();
    let events_before = events_snapshot(&db.pool, org_id).await;
    let slots_before = slots(&db.pool, org_id).await;

    // Moving the split would take a new room slot and keep the link: the room refusal
    // with its one audit row wins over the meeting refusal.
    let mut patch = following(2, "Part two");
    patch.start_local = Some(Some("2027-01-20T15:00:00".to_owned()));
    let result = svc.update(&guest, master.id, patch).await;
    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "the room refusal must win over the meeting refusal, got {result:?}"
    );
    assert_eq!(events_snapshot(&db.pool, org_id).await, events_before);
    assert_eq!(slots(&db.pool, org_id).await, slots_before);
    assert_one_blocked_audit(&db.pool, org_id, room_id, REQUEST_ID).await;
    assert!(
        fake.calls().is_empty(),
        "nothing may be provisioned: {:?}",
        fake.calls()
    );
    db.finish().await;
}

#[tokio::test]
async fn guest_split_meeting_refusal_beats_the_room_clash_it_also_earns() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner, "Room A").await;
    let organizer = member(&db.pool, org_id).await;
    let attendee = occ_member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let master = svc
        .create(
            &organizer,
            CreateEvent {
                title: "Weekly sync".to_owned(),
                room_id: Some(room_id.to_string()),
                attendee_ids: Some(vec![attendee.user_id.to_string()]),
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
    svc.add_conference(&organizer, master.id).await.unwrap();
    let guest = demote_to_guest(&db.pool, &organizer, REQUEST_ID).await;
    fake.clear_calls();
    let events_before = events_snapshot(&db.pool, org_id).await;
    let slots_before = slots(&db.pool, org_id).await;
    let moved_split = || {
        let mut patch = following(2, "Part two");
        patch.start_local = Some(Some("2027-01-13T14:00:00".to_owned()));
        patch
    };

    // One week earlier than the split point: every wanted slot is already held, so the
    // guest room rule passes, but the first slot clashes with the second occurrence,
    // which the old series keeps. The meeting refusal comes first and audits nothing.
    let refused = svc.update(&guest, master.id, moved_split()).await;
    assert_guest_cannot_host(refused);
    assert_eq!(events_snapshot(&db.pool, org_id).await, events_before);
    assert_eq!(slots(&db.pool, org_id).await, slots_before);
    assert_no_blocked_audit(&db.pool, org_id).await;
    assert!(
        fake.calls().is_empty(),
        "nothing may be provisioned: {:?}",
        fake.calls()
    );

    // The same edit by a member reaches the clash on that kept second occurrence.
    sqlx::query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(organizer.user_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let clashed = svc.update(&organizer, master.id, moved_split()).await;
    let err = clashed.expect_err("the member edit must hit the room clash");
    assert!(
        matches!(err, CalendarError::RoomBookingConflict),
        "expected RoomBookingConflict, got {err:?}"
    );
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::RoomBookingConflict);
    assert_eq!(api.status(), 409);
    assert_eq!(events_snapshot(&db.pool, org_id).await, events_before);
    assert_eq!(slots(&db.pool, org_id).await, slots_before);
    assert_no_blocked_audit(&db.pool, org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn member_split_still_starts_a_meeting_for_the_new_series() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let attendee = occ_member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, meeting) =
        linked_series(&svc, &owner, vec![attendee.user_id.to_string()]).await;
    fake.clear_calls();
    let ev = svc
        .update(&owner, master.id, following(2, "Part two"))
        .await
        .unwrap();
    assert_ne!(ev.id, master.id, "following splits into a new series");
    let new_meeting = meeting_id_of(&ev.conference);
    assert_ne!(new_meeting, meeting, "the new series gets its own meeting");
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
    assert!(
        fake.calls().iter().any(|call| matches!(
            call,
            ProvisionCall::Provision(req) if req.calendar_event_id == ev.id
        )),
        "the split provisions the new series meeting: {:?}",
        fake.calls()
    );
    db.finish().await;
}
