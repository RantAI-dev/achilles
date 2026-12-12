//! A former organizer who is now a guest keeps the team, layer and attendees an event
//! already had: edits that repeat them unchanged (or remove them) succeed, while moving
//! onto the `team` layer, adding or changing the team, or adding an attendee is refused
//! with 403 and no blocked audit row. Moving onto the `rooms` layer or adding a room
//! stays a blocked booking with exactly one audit row. The event is made as a member,
//! then the organizer's `org_members.role` is set to `guest`.

use achilles_auth::OrgRole;
use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, CreateRoom, EventService, RoomService,
    UpdateEvent,
};
use achilles_core::request_id::RequestId;
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

const K1: &str = "2027-01-11T03:00:00.000Z";
const K2: &str = "2027-01-18T03:00:00.000Z";

async fn member(pool: &PgPool, org_id: Uuid) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Rina Wijaya', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    Caller {
        user_id,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    }
}

async fn demote_to_guest(pool: &PgPool, member: &Caller) -> Caller {
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(member.org_id)
        .bind(member.user_id)
        .execute(pool)
        .await
        .unwrap();
    Caller {
        user_id: member.user_id,
        org_id: member.org_id,
        role: OrgRole::Guest,
        request_id: Some(RequestId::from_header(Some("req-guest-team-edit"))),
    }
}

async fn room(pool: &PgPool, owner: &Caller, name: &str) -> Uuid {
    RoomService::new(pool.clone())
        .create(
            owner,
            CreateRoom {
                name: name.to_owned(),
                floor: None,
                capacity: 8,
                equipment: None,
                color: None,
                is_approval_required: None,
                notes: None,
            },
        )
        .await
        .unwrap()
        .id
}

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

type SlotSnapshot = Vec<(String, Option<String>, String, String)>;

async fn slots(pool: &PgPool, org_id: Uuid) -> SlotSnapshot {
    sqlx::query_as(
        "SELECT room_id::text, \
                to_char(recurrence_instance_start AT TIME ZONE 'UTC', \
                        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(upper(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM room_bookings WHERE org_id = $1 \
         ORDER BY recurrence_instance_start NULLS FIRST, room_id, lower(slot)",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn events_snapshot(pool: &PgPool, org_id: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT concat_ws('|', id::text, title, layer, coalesce(team_id::text, ''), \
                coalesce(room_id::text, ''), coalesce(rrule, ''), \
                coalesce(series_id::text, ''), coalesce(recurrence_instance_start::text, '')) \
         FROM calendar_events WHERE org_id = $1 ORDER BY id",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

type BlockedRow = (
    String,
    String,
    Option<String>,
    Option<Uuid>,
    Option<String>,
    Value,
);

async fn assert_one_blocked_audit(pool: &PgPool, org_id: Uuid, room_id: Uuid) {
    let rows: Vec<BlockedRow> = sqlx::query_as(
        "SELECT outcome, actor_type, object_type, object_id, request_id, metadata \
         FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked' \
         ORDER BY created_at ASC, id ASC",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 1, "exactly one blocked audit row: {rows:?}");
    assert_eq!(rows[0].0, "blocked");
    assert_eq!(rows[0].1, "guest");
    assert_eq!(rows[0].2.as_deref(), Some("meeting_room"));
    assert_eq!(rows[0].3, Some(room_id));
    assert_eq!(rows[0].4.as_deref(), Some("req-guest-team-edit"));
    assert_eq!(rows[0].5["operation"], "event_update");
}

async fn assert_no_blocked_audit(pool: &PgPool, org_id: Uuid) {
    let blocked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked'",
    )
    .bind(org_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(blocked, 0, "no blocked audit row may be written");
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
    assert_one_blocked_audit(&db.pool, s.org, expected_room).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
    let guest = demote_to_guest(&db.pool, &s.organizer).await;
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
