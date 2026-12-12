//! A former member who organized an event with a room and is now a guest keeps the booking
//! they already had: edits that leave the room and its times untouched (or remove the room)
//! succeed, while edits that add, change or move the booking are refused with exactly one
//! `calendar.room_booking_blocked` audit row and no change. The event is made as a member
//! with the room booked, then the organizer's `org_members.role` is set to `guest`.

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
        request_id: Some(RequestId::from_header(Some("req-guest-room-edit"))),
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

async fn booked_event(pool: &PgPool, caller: &Caller, room_id: Uuid, rrule: Option<&str>) -> Uuid {
    EventService::new(pool.clone())
        .create(
            caller,
            CreateEvent {
                title: "Booked standup".to_owned(),
                room_id: Some(room_id.to_string()),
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

struct Fixture {
    org_id: Uuid,
    room_a: Uuid,
    room_b: Uuid,
    event_id: Uuid,
    guest: Caller,
}

/// Creates the event as a member holding `room_a`, then demotes the organizer to guest.
async fn fixture(db: &TestDb, rrule: Option<&str>) -> Fixture {
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Room A").await;
    let room_b = room(&db.pool, &owner, "Room B").await;
    let member = member(&db.pool, org_id).await;
    let event_id = booked_event(&db.pool, &member, room_a, rrule).await;
    let guest = demote_to_guest(&db.pool, &member).await;
    Fixture {
        org_id,
        room_a,
        room_b,
        event_id,
        guest,
    }
}

type SlotSnapshot = Vec<(String, Option<String>, String, String)>;

/// The booked slots of the org as `(room, instance key, start, end)`, ignoring which event
/// row holds them: a scoped edit may move a hold to an exception or a new series row without
/// changing the booking.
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
        "SELECT concat_ws('|', id::text, title, coalesce(room_id::text, ''), \
                coalesce(rrule, ''), coalesce(start_at::text, ''), \
                coalesce(end_at::text, ''), coalesce(series_id::text, ''), \
                coalesce(recurrence_instance_start::text, '')) \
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
    assert_eq!(rows[0].4.as_deref(), Some("req-guest-room-edit"));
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
    assert_eq!(blocked, 0, "an allowed edit writes no blocked audit row");
}

async fn assert_refused_unchanged_audited_once(
    db: &TestDb,
    fx: &Fixture,
    event_id: Uuid,
    patch: UpdateEvent,
    expected_room: Uuid,
) {
    let events_before = events_snapshot(&db.pool, fx.org_id).await;
    let slots_before = slots(&db.pool, fx.org_id).await;
    let result = EventService::new(db.pool.clone())
        .update(&fx.guest, event_id, patch)
        .await;
    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "the guest booking edit must be refused with PermissionDenied, got {result:?}"
    );
    assert_eq!(
        events_snapshot(&db.pool, fx.org_id).await,
        events_before,
        "the refused edit must not change any event"
    );
    assert_eq!(
        slots(&db.pool, fx.org_id).await,
        slots_before,
        "the refused edit must not change any booking"
    );
    assert_one_blocked_audit(&db.pool, fx.org_id, expected_room).await;
}

fn title_patch(title: &str) -> UpdateEvent {
    UpdateEvent {
        title: Some(Some(title.to_owned())),
        ..Default::default()
    }
}

fn scoped_patch(scope: &str, instance_start: Option<&str>) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some(scope.to_owned()),
        instance_start: instance_start.map(str::to_owned),
        ..Default::default()
    }
}

#[tokio::test]
async fn guest_title_edit_on_a_single_event_keeps_the_booking() {
    let db = TestDb::new().await;
    let fx = fixture(&db, None).await;
    let slots_before = slots(&db.pool, fx.org_id).await;
    assert_eq!(slots_before.len(), 1);

    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, fx.event_id, title_patch("Retitled single"))
        .await
        .unwrap();

    assert_eq!(ev.title, "Retitled single");
    assert_eq!(ev.room_id, Some(fx.room_a));
    assert_eq!(slots(&db.pool, fx.org_id).await, slots_before);
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_room_change_on_a_single_event_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, None).await;
    let patch = UpdateEvent {
        room_id: Some(Some(fx.room_b.to_string())),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_b).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_time_move_on_a_single_event_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, None).await;
    let patch = UpdateEvent {
        start_local: Some(Some("2027-01-04T11:00:00".to_owned())),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_recurrence_to_a_single_room_event_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, None).await;
    let patch = UpdateEvent {
        rrule: Some(Some("FREQ=WEEKLY;COUNT=6".to_owned())),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_removing_the_room_from_a_single_event_succeeds() {
    let db = TestDb::new().await;
    let fx = fixture(&db, None).await;
    let patch = UpdateEvent {
        room_id: Some(None),
        ..Default::default()
    };

    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, fx.event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.room_id, None);
    assert!(slots(&db.pool, fx.org_id).await.is_empty());
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_title_edit_on_one_occurrence_keeps_the_booking() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let slots_before = slots(&db.pool, fx.org_id).await;
    assert_eq!(slots_before.len(), 6);

    let mut patch = scoped_patch("this", Some(K1));
    patch.title = Some(Some("Retitled occurrence".to_owned()));
    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, fx.event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.title, "Retitled occurrence");
    assert_eq!(ev.room_id, Some(fx.room_a));
    assert_ne!(
        ev.id, fx.event_id,
        "the retitled occurrence is an exception"
    );
    assert_eq!(slots(&db.pool, fx.org_id).await, slots_before);
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_room_change_on_one_occurrence_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("this", Some(K1));
    patch.room_id = Some(Some(fx.room_b.to_string()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_b).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_time_move_on_one_occurrence_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("this", Some(K1));
    patch.start_local = Some(Some("2027-01-11T14:00:00".to_owned()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_title_edit_with_scope_all_keeps_the_booking() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let slots_before = slots(&db.pool, fx.org_id).await;
    assert_eq!(slots_before.len(), 6);

    let mut patch = scoped_patch("all", None);
    patch.title = Some(Some("Retitled series".to_owned()));
    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, fx.event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.title, "Retitled series");
    assert_eq!(ev.room_id, Some(fx.room_a));
    assert_eq!(slots(&db.pool, fx.org_id).await, slots_before);
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_room_change_with_scope_all_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("all", None);
    patch.room_id = Some(Some(fx.room_b.to_string()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_b).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_time_move_with_scope_all_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("all", None);
    patch.start_local = Some(Some("2027-01-04T11:00:00".to_owned()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_extending_the_recurrence_with_scope_all_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("all", None);
    patch.rrule = Some(Some("FREQ=WEEKLY;COUNT=8".to_owned()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_removing_the_room_with_scope_all_succeeds() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("all", None);
    patch.room_id = Some(None);

    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, fx.event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.room_id, None);
    assert!(slots(&db.pool, fx.org_id).await.is_empty());
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_title_edit_with_scope_following_keeps_the_booking() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let slots_before = slots(&db.pool, fx.org_id).await;
    assert_eq!(slots_before.len(), 6);

    let mut patch = scoped_patch("following", Some(K2));
    patch.title = Some(Some("Retitled following".to_owned()));
    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, fx.event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.title, "Retitled following");
    assert_eq!(ev.room_id, Some(fx.room_a));
    assert_ne!(ev.id, fx.event_id, "following splits into a new series");
    assert_eq!(slots(&db.pool, fx.org_id).await, slots_before);
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_room_change_with_scope_following_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("following", Some(K2));
    patch.room_id = Some(Some(fx.room_b.to_string()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_b).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_time_move_with_scope_following_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("following", Some(K2));
    patch.start_local = Some(Some("2027-01-18T11:00:00".to_owned()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_extending_the_recurrence_with_scope_following_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut patch = scoped_patch("following", Some(K2));
    patch.rrule = Some(Some("FREQ=WEEKLY;COUNT=8".to_owned()));
    assert_refused_unchanged_audited_once(&db, &fx, fx.event_id, patch, fx.room_a).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_removing_the_room_with_scope_following_succeeds() {
    let db = TestDb::new().await;
    let fx = fixture(&db, Some("FREQ=WEEKLY;COUNT=6")).await;
    let slots_before = slots(&db.pool, fx.org_id).await;
    assert_eq!(slots_before.len(), 6);

    let mut patch = scoped_patch("following", Some(K2));
    patch.room_id = Some(None);
    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, fx.event_id, patch)
        .await
        .unwrap();

    assert_eq!(ev.room_id, None);
    let slots_after = slots(&db.pool, fx.org_id).await;
    assert_eq!(
        slots_after.len(),
        2,
        "only the holds before the split remain"
    );
    assert_eq!(slots_after.as_slice(), &slots_before[..2]);
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

/// A series whose second occurrence the member moved to 14:00, so the exception holds the
/// room at the moved time; the organizer is then demoted to guest.
async fn exception_fixture(db: &TestDb) -> (Fixture, Uuid) {
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Room A").await;
    let room_b = room(&db.pool, &owner, "Room B").await;
    let member = member(&db.pool, org_id).await;
    let master_id = booked_event(&db.pool, &member, room_a, Some("FREQ=WEEKLY;COUNT=6")).await;
    let mut moved = scoped_patch("this", Some(K1));
    moved.start_local = Some(Some("2027-01-11T14:00:00".to_owned()));
    let exception = EventService::new(db.pool.clone())
        .update(&member, master_id, moved)
        .await
        .unwrap();
    let guest = demote_to_guest(&db.pool, &member).await;
    (
        Fixture {
            org_id,
            room_a,
            room_b,
            event_id: master_id,
            guest,
        },
        exception.id,
    )
}

#[tokio::test]
async fn guest_title_edit_on_an_exception_keeps_the_booking() {
    let db = TestDb::new().await;
    let (fx, exception_id) = exception_fixture(&db).await;
    let slots_before = slots(&db.pool, fx.org_id).await;
    assert_eq!(slots_before.len(), 6);

    let ev = EventService::new(db.pool.clone())
        .update(&fx.guest, exception_id, title_patch("Retitled exception"))
        .await
        .unwrap();

    assert_eq!(ev.title, "Retitled exception");
    assert_eq!(ev.room_id, Some(fx.room_a));
    assert_eq!(slots(&db.pool, fx.org_id).await, slots_before);
    assert_no_blocked_audit(&db.pool, fx.org_id).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_time_move_on_an_exception_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let (fx, exception_id) = exception_fixture(&db).await;
    let patch = UpdateEvent {
        start_local: Some(Some("2027-01-11T15:00:00".to_owned())),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &fx, exception_id, patch, fx.room_a).await;
    db.finish().await;
}
