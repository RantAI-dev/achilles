//! A former organizer who is now a guest keeps the team, layer and attendees an event
//! already had: edits that repeat them unchanged (or remove them) succeed, while moving
//! onto the `team` layer, adding or changing the team, or adding an attendee is refused
//! with 403 and no blocked audit row. Moving onto the `rooms` layer or adding a room
//! stays a blocked booking with exactly one audit row. The event is made as a member,
//! then the organizer's `org_members.role` is set to `guest`.

use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, EventService, UpdateEvent,
};
use sqlx::PgPool;
use uuid::Uuid;

use super::guest_edit_support::{
    assert_no_blocked_audit, assert_one_blocked_audit, demote_to_guest, events_snapshot, member,
    room, slots,
};
use super::pg::TestDb;
use super::setup_org_and_users;

const K1: &str = "2027-01-11T03:00:00.000Z";
const K2: &str = "2027-01-18T03:00:00.000Z";

async fn team(pool: &PgPool, org_id: Uuid, lead: &Caller, members: &[&Caller]) -> Uuid {
    let team_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO teams (id, org_id, handle, name, lead_id) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(team_id)
    .bind(org_id)
    .bind(format!("t{}", &team_id.simple().to_string()[20..]))
    .bind("Platform")
    .bind(lead.user_id)
    .execute(pool)
    .await
    .unwrap();
    for m in members {
        sqlx::query(
            "INSERT INTO team_members (id, org_id, team_id, user_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(team_id)
        .bind(m.user_id)
        .execute(pool)
        .await
        .unwrap();
    }
    team_id
}

struct Setup {
    org: Uuid,
    room_a: Uuid,
    room_b: Uuid,
    team_a: Uuid,
    team_b: Uuid,
    organizer: Caller,
    attendee: Caller,
    other: Caller,
}

async fn setup(db: &TestDb) -> Setup {
    let (org, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Room A").await;
    let room_b = room(&db.pool, &owner, "Room B").await;
    let organizer = member(&db.pool, org).await;
    let attendee = member(&db.pool, org).await;
    let other = member(&db.pool, org).await;
    let team_a = team(&db.pool, org, &owner, &[&organizer, &attendee, &other]).await;
    let team_b = team(&db.pool, org, &owner, &[&organizer, &attendee, &other]).await;
    Setup {
        org,
        room_a,
        room_b,
        team_a,
        team_b,
        organizer,
        attendee,
        other,
    }
}

async fn team_event(s: &Setup, pool: &PgPool, rrule: Option<&str>) -> Uuid {
    EventService::new(pool.clone())
        .create(
            &s.organizer,
            CreateEvent {
                title: "Team standup".to_owned(),
                layer: Some("team".to_owned()),
                team_id: Some(s.team_a.to_string()),
                room_id: Some(s.room_a.to_string()),
                attendee_ids: Some(vec![s.attendee.user_id.to_string()]),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                rrule: rrule.map(str::to_owned),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id
}

async fn personal_event(
    s: &Setup,
    pool: &PgPool,
    room_id: Option<Uuid>,
    with_attendee: bool,
) -> Uuid {
    EventService::new(pool.clone())
        .create(
            &s.organizer,
            CreateEvent {
                title: "Personal event".to_owned(),
                room_id: room_id.map(|r| r.to_string()),
                attendee_ids: with_attendee.then(|| vec![s.attendee.user_id.to_string()]),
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

/// A denied refusal (team or attendee rules): 403, no audit row, nothing changed.
async fn assert_denied_no_audit(
    db: &TestDb,
    s: &Setup,
    guest: &Caller,
    event_id: Uuid,
    patch: UpdateEvent,
) {
    let events_before = events_snapshot(&db.pool, s.org).await;
    let slots_before = slots(&db.pool, s.org).await;
    let result = EventService::new(db.pool.clone())
        .update(guest, event_id, patch)
        .await;
    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "the guest edit must be refused with PermissionDenied, got {result:?}"
    );
    assert_eq!(events_snapshot(&db.pool, s.org).await, events_before);
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
}

/// A room refusal: 403, exactly one blocked audit row, nothing changed.
async fn assert_room_refused_audited_once(
    db: &TestDb,
    s: &Setup,
    guest: &Caller,
    event_id: Uuid,
    patch: UpdateEvent,
    expected_room: Uuid,
) {
    let events_before = events_snapshot(&db.pool, s.org).await;
    let slots_before = slots(&db.pool, s.org).await;
    let result = EventService::new(db.pool.clone())
        .update(guest, event_id, patch)
        .await;
    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "the guest edit must be refused with PermissionDenied, got {result:?}"
    );
    assert_eq!(events_snapshot(&db.pool, s.org).await, events_before);
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_one_blocked_audit(&db.pool, s.org, expected_room, "req-guest-team-edit").await;
}

/// A patch that repeats the team event's layer, team, room and attendee list verbatim.
fn repeat_patch(s: &Setup, title: &str) -> UpdateEvent {
    UpdateEvent {
        title: Some(Some(title.to_owned())),
        layer: Some(Some("team".to_owned())),
        team_id: Some(Some(s.team_a.to_string())),
        room_id: Some(Some(s.room_a.to_string())),
        attendee_ids: Some(Some(vec![s.attendee.user_id.to_string()])),
        ..Default::default()
    }
}

fn assert_team_event_kept(ev: &achilles_calendar::CalendarEvent, s: &Setup, title: &str) {
    assert_eq!(ev.title, title);
    assert_eq!(ev.layer, "team");
    assert_eq!(ev.team_id, Some(s.team_a));
    assert_eq!(ev.room_id, Some(s.room_a));
    assert!(
        ev.attendees.iter().any(|a| a.user_id == s.attendee.user_id),
        "the attendee stays on the event: {:?}",
        ev.attendees
    );
}

// ---- Unchanged team, layer and attendees stay editable on every edit path. ----

#[tokio::test]
async fn guest_single_team_event_edit_repeating_team_and_attendees_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event(&s, &db.pool, None).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;

    let ev = EventService::new(db.pool.clone())
        .update(&guest, event_id, repeat_patch(&s, "Retitled single"))
        .await
        .unwrap();

    assert_team_event_kept(&ev, &s, "Retitled single");
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_this_occurrence_edit_repeating_team_and_attendees_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;
    assert_eq!(slots_before.len(), 6);

    let mut patch = repeat_patch(&s, "Retitled occurrence");
    patch.edit_scope = Some("this".to_owned());
    patch.instance_start = Some(K1.to_owned());
    let ev = EventService::new(db.pool.clone())
        .update(&guest, master, patch)
        .await
        .unwrap();

    assert_team_event_kept(&ev, &s, "Retitled occurrence");
    assert_ne!(ev.id, master, "the retitled occurrence is an exception");
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_exception_edit_repeating_team_and_attendees_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut retitle = UpdateEvent {
        edit_scope: Some("this".to_owned()),
        instance_start: Some(K1.to_owned()),
        ..Default::default()
    };
    retitle.title = Some(Some("Member retitled one".to_owned()));
    let exception = EventService::new(db.pool.clone())
        .update(&s.organizer, master, retitle)
        .await
        .unwrap();
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;

    let ev = EventService::new(db.pool.clone())
        .update(&guest, exception.id, repeat_patch(&s, "Retitled exception"))
        .await
        .unwrap();

    assert_team_event_kept(&ev, &s, "Retitled exception");
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_all_edit_repeating_team_and_attendees_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;

    let mut patch = repeat_patch(&s, "Retitled series");
    patch.edit_scope = Some("all".to_owned());
    let ev = EventService::new(db.pool.clone())
        .update(&guest, master, patch)
        .await
        .unwrap();

    assert_team_event_kept(&ev, &s, "Retitled series");
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_following_edit_repeating_team_and_attendees_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;

    let mut patch = repeat_patch(&s, "Retitled following");
    patch.edit_scope = Some("following".to_owned());
    patch.instance_start = Some(K2.to_owned());
    let ev = EventService::new(db.pool.clone())
        .update(&guest, master, patch)
        .await
        .unwrap();

    assert_team_event_kept(&ev, &s, "Retitled following");
    assert_ne!(ev.id, master, "following splits into a new series");
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

// ---- Team and attendee additions are denied without an audit row. ----

#[tokio::test]
async fn guest_moving_onto_the_team_layer_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = personal_event(&s, &db.pool, Some(s.room_a), true).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        layer: Some(Some("team".to_owned())),
        team_id: Some(Some(s.team_a.to_string())),
        ..Default::default()
    };
    assert_denied_no_audit(&db, &s, &guest, event_id, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_changing_the_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event(&s, &db.pool, None).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        layer: Some(Some("team".to_owned())),
        team_id: Some(Some(s.team_b.to_string())),
        ..Default::default()
    };
    assert_denied_no_audit(&db, &s, &guest, event_id, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_an_attendee_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event(&s, &db.pool, None).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        attendee_ids: Some(Some(vec![
            s.attendee.user_id.to_string(),
            s.other.user_id.to_string(),
        ])),
        ..Default::default()
    };
    assert_denied_no_audit(&db, &s, &guest, event_id, patch).await;
    db.finish().await;
}

// ---- Room additions and moves onto the rooms layer stay audited bookings. ----

#[tokio::test]
async fn guest_moving_onto_the_rooms_layer_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = personal_event(&s, &db.pool, Some(s.room_a), false).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        layer: Some(Some("rooms".to_owned())),
        ..Default::default()
    };
    assert_room_refused_audited_once(&db, &s, &guest, event_id, patch, s.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_a_room_to_a_roomless_event_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = personal_event(&s, &db.pool, None, false).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        room_id: Some(Some(s.room_b.to_string())),
        ..Default::default()
    };
    assert_room_refused_audited_once(&db, &s, &guest, event_id, patch, s.room_b).await;
    db.finish().await;
}

// ---- Removals, the organizer as a repeated attendee, and a same-instant zone rename. ----

#[tokio::test]
async fn guest_removing_the_team_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event(&s, &db.pool, None).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;
    let patch = UpdateEvent {
        title: Some(Some("Left the team".to_owned())),
        layer: Some(Some("personal".to_owned())),
        ..Default::default()
    };

    let ev = EventService::new(db.pool.clone())
        .update(&guest, event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.title, "Left the team");
    assert_eq!(ev.layer, "personal");
    assert_eq!(ev.team_id, None);
    assert_eq!(ev.room_id, Some(s.room_a));
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_removing_attendees_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event(&s, &db.pool, None).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;
    let patch = UpdateEvent {
        title: Some(Some("Solo now".to_owned())),
        attendee_ids: Some(Some(vec![])),
        ..Default::default()
    };

    let ev = EventService::new(db.pool.clone())
        .update(&guest, event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.title, "Solo now");
    assert_eq!(ev.team_id, Some(s.team_a));
    assert!(
        ev.attendees
            .iter()
            .all(|a| a.user_id == s.organizer.user_id),
        "only the organizer remains: {:?}",
        ev.attendees
    );
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_organizer_id_in_attendee_ids_is_not_an_addition() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event(&s, &db.pool, None).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        title: Some(Some("Still the same people".to_owned())),
        attendee_ids: Some(Some(vec![
            s.attendee.user_id.to_string(),
            s.organizer.user_id.to_string(),
        ])),
        ..Default::default()
    };

    let ev = EventService::new(db.pool.clone())
        .update(&guest, event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.title, "Still the same people");
    assert!(
        ev.attendees.iter().any(|a| a.user_id == s.attendee.user_id),
        "the attendee stays: {:?}",
        ev.attendees
    );
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_zone_rename_at_the_same_instant_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = personal_event(&s, &db.pool, Some(s.room_a), false).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;
    assert_eq!(slots_before.len(), 1);
    // Asia/Jakarta and Asia/Bangkok are both UTC+7, so keeping the wall clock keeps the instant.
    let patch = UpdateEvent {
        time_zone: Some(Some("Asia/Bangkok".to_owned())),
        ..Default::default()
    };

    let ev = EventService::new(db.pool.clone())
        .update(&guest, event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.time_zone.as_deref(), Some("Asia/Bangkok"));
    assert_eq!(ev.room_id, Some(s.room_a));
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

// ---- Widening a private team event to the whole team is the same refusal as joining it. ----

async fn team_event_visibility(s: &Setup, pool: &PgPool, rrule: Option<&str>, vis: &str) -> Uuid {
    EventService::new(pool.clone())
        .create(
            &s.organizer,
            CreateEvent {
                title: "Team standup".to_owned(),
                layer: Some("team".to_owned()),
                team_id: Some(s.team_a.to_string()),
                visibility: Some(vis.to_owned()),
                room_id: Some(s.room_a.to_string()),
                attendee_ids: Some(vec![s.attendee.user_id.to_string()]),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                rrule: rrule.map(str::to_owned),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id
}

/// A team mate who is not an attendee must not find a private team event.
async fn assert_teammate_not_found(db: &TestDb, s: &Setup, event_id: Uuid) {
    let got = EventService::new(db.pool.clone())
        .get(&s.other, event_id)
        .await;
    assert!(
        matches!(got, Err(CalendarError::Contacts(ContactsError::NotFound))),
        "the team mate must not find the private event, got {got:?}"
    );
}

#[tokio::test]
async fn guest_single_private_team_visibility_widening_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event_visibility(&s, &db.pool, None, "private").await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    assert_teammate_not_found(&db, &s, event_id).await;
    let patch = UpdateEvent {
        visibility: Some(Some("default".to_owned())),
        ..Default::default()
    };
    assert_denied_no_audit(&db, &s, &guest, event_id, patch).await;
    assert_teammate_not_found(&db, &s, event_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_all_private_team_visibility_widening_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event_visibility(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6"), "private").await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        visibility: Some(Some("default".to_owned())),
        edit_scope: Some("all".to_owned()),
        ..Default::default()
    };
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    assert_teammate_not_found(&db, &s, master).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_narrowing_team_visibility_to_private_succeeds() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = team_event(&s, &db.pool, None).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = UpdateEvent {
        visibility: Some(Some("private".to_owned())),
        ..Default::default()
    };
    let ev = EventService::new(db.pool.clone())
        .update(&guest, event_id, patch)
        .await
        .unwrap();
    assert_eq!(ev.visibility, "private");
    assert_eq!(ev.team_id, Some(s.team_a));
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

// ---- Attendee and team additions are denied on every scoped path, not only single. ----

async fn personal_series_event(s: &Setup, pool: &PgPool) -> Uuid {
    EventService::new(pool.clone())
        .create(
            &s.organizer,
            CreateEvent {
                title: "Personal series".to_owned(),
                room_id: Some(s.room_a.to_string()),
                attendee_ids: Some(vec![s.attendee.user_id.to_string()]),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=WEEKLY;COUNT=6".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id
}

async fn member_exception(
    s: &Setup,
    pool: &PgPool,
    master: Uuid,
) -> achilles_calendar::CalendarEvent {
    let mut retitle = UpdateEvent {
        edit_scope: Some("this".to_owned()),
        instance_start: Some(K1.to_owned()),
        ..Default::default()
    };
    retitle.title = Some(Some("Member retitled one".to_owned()));
    EventService::new(pool.clone())
        .update(&s.organizer, master, retitle)
        .await
        .unwrap()
}

fn attendee_add_patch(s: &Setup) -> UpdateEvent {
    UpdateEvent {
        attendee_ids: Some(Some(vec![
            s.attendee.user_id.to_string(),
            s.other.user_id.to_string(),
        ])),
        ..Default::default()
    }
}

fn team_change_patch(s: &Setup) -> UpdateEvent {
    UpdateEvent {
        layer: Some(Some("team".to_owned())),
        team_id: Some(Some(s.team_b.to_string())),
        ..Default::default()
    }
}

fn team_add_patch(s: &Setup) -> UpdateEvent {
    UpdateEvent {
        layer: Some(Some("team".to_owned())),
        team_id: Some(Some(s.team_a.to_string())),
        ..Default::default()
    }
}

fn scoped(mut patch: UpdateEvent, scope: &str, instance: Option<&str>) -> UpdateEvent {
    patch.edit_scope = Some(scope.to_owned());
    patch.instance_start = instance.map(str::to_owned);
    patch
}

#[tokio::test]
async fn guest_this_adding_an_attendee_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(attendee_add_patch(&s), "this", Some(K1));
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_this_changing_the_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(team_change_patch(&s), "this", Some(K1));
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_this_adding_a_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = personal_series_event(&s, &db.pool).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(team_add_patch(&s), "this", Some(K1));
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_exception_adding_an_attendee_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let exception = member_exception(&s, &db.pool, master).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    assert_denied_no_audit(&db, &s, &guest, exception.id, attendee_add_patch(&s)).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_exception_changing_the_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let exception = member_exception(&s, &db.pool, master).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    assert_denied_no_audit(&db, &s, &guest, exception.id, team_change_patch(&s)).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_exception_adding_a_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = personal_series_event(&s, &db.pool).await;
    let exception = member_exception(&s, &db.pool, master).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    assert_denied_no_audit(&db, &s, &guest, exception.id, team_add_patch(&s)).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_all_adding_an_attendee_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(attendee_add_patch(&s), "all", None);
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_all_changing_the_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(team_change_patch(&s), "all", None);
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_all_adding_a_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = personal_series_event(&s, &db.pool).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(team_add_patch(&s), "all", None);
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_following_adding_an_attendee_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(attendee_add_patch(&s), "following", Some(K2));
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_following_changing_the_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = team_event(&s, &db.pool, Some("FREQ=WEEKLY;COUNT=6")).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(team_change_patch(&s), "following", Some(K2));
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_following_adding_a_team_is_denied() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let master = personal_series_event(&s, &db.pool).await;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let patch = scoped(team_add_patch(&s), "following", Some(K2));
    assert_denied_no_audit(&db, &s, &guest, master, patch).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_event_staying_on_the_rooms_layer_with_its_room_is_editable() {
    let db = TestDb::new().await;
    let s = setup(&db).await;
    let event_id = EventService::new(db.pool.clone())
        .create(
            &s.organizer,
            CreateEvent {
                title: "Town hall".to_owned(),
                layer: Some("rooms".to_owned()),
                room_id: Some(s.room_a.to_string()),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id;
    let guest = demote_to_guest(&db.pool, &s.organizer, "req-guest-team-edit").await;
    let slots_before = slots(&db.pool, s.org).await;
    let patch = UpdateEvent {
        title: Some(Some("Retitled town hall".to_owned())),
        layer: Some(Some("rooms".to_owned())),
        room_id: Some(Some(s.room_a.to_string())),
        ..Default::default()
    };
    let ev = EventService::new(db.pool.clone())
        .update(&guest, event_id, patch)
        .await
        .unwrap();
    assert_eq!(ev.title, "Retitled town hall");
    assert_eq!(ev.layer, "rooms");
    assert_eq!(ev.room_id, Some(s.room_a));
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}
