//! A guest `all` or `following` edit rebuilds the series holds from the master and drops the
//! live exceptions. When a member moved one occurrence (in time, to another room, or out of
//! its room), that rebuild would book a slot the series did not hold before, so the guest
//! edit is refused as a blocked room booking instead: 403, exactly one
//! `calendar.room_booking_blocked` audit row, and no change to events or `room_bookings`.
//! Shortening a series books nothing new and is allowed; extending it is refused. A guest
//! also may not move an event onto the `rooms` layer, which create refuses the same way.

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
const K3: &str = "2027-01-25T03:00:00.000Z";

type Slot = (String, String, String);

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

async fn demote(pool: &PgPool, m: &Caller) -> Caller {
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(m.org_id)
        .bind(m.user_id)
        .execute(pool)
        .await
        .unwrap();
    Caller {
        user_id: m.user_id,
        org_id: m.org_id,
        role: OrgRole::Guest,
        request_id: Some(RequestId::from_header(Some("req-guest-rebuild"))),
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

struct Series {
    org: Uuid,
    room_a: Uuid,
    room_b: Uuid,
    master: Uuid,
    member: Caller,
}

async fn create_event(pool: &PgPool, caller: &Caller, room_id: Option<Uuid>, rrule: &str) -> Uuid {
    EventService::new(pool.clone())
        .create(
            caller,
            CreateEvent {
                title: "Booked standup".to_owned(),
                room_id: room_id.map(|r| r.to_string()),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                rrule: Some(rrule.to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id
}

/// A weekly series as a member, with `room_a` booked when `with_room`; the organizer is
/// demoted only when the caller asks via `demote_after`.
async fn series(db: &TestDb, rrule: &str, with_room: bool) -> Series {
    let (org, owner, _g) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Room A").await;
    let room_b = room(&db.pool, &owner, "Room B").await;
    let member = member(&db.pool, org).await;
    let master = create_event(&db.pool, &member, with_room.then_some(room_a), rrule).await;
    Series {
        org,
        room_a,
        room_b,
        master,
        member,
    }
}

async fn member_this(pool: &PgPool, caller: &Caller, master: Uuid, patch: UpdateEvent) {
    EventService::new(pool.clone())
        .update(caller, master, patch)
        .await
        .unwrap();
}

fn this_at(instance: &str) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("this".to_owned()),
        instance_start: Some(instance.to_owned()),
        ..Default::default()
    }
}

fn moved_to(instance: &str, start_local: &str) -> UpdateEvent {
    UpdateEvent {
        start_local: Some(Some(start_local.to_owned())),
        ..this_at(instance)
    }
}

fn with_room(instance: &str, room_id: Option<Uuid>) -> UpdateEvent {
    UpdateEvent {
        room_id: Some(room_id.map(|r| r.to_string())),
        ..this_at(instance)
    }
}

fn scoped(scope: &str, instance: Option<&str>, title: &str) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some(scope.to_owned()),
        instance_start: instance.map(str::to_owned),
        title: Some(Some(title.to_owned())),
        ..Default::default()
    }
}

/// Booked `(room, start, end)` slots of the org, ignoring which event row holds them.
async fn slots(pool: &PgPool, org: Uuid) -> Vec<Slot> {
    sqlx::query_as(
        "SELECT room_id::text, \
                to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI'), \
                to_char(upper(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI') \
         FROM room_bookings WHERE org_id = $1 ORDER BY 1, 2, 3",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn events_snapshot(pool: &PgPool, org: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT concat_ws('|', id::text, title, layer, coalesce(room_id::text, ''), \
                coalesce(rrule, ''), coalesce(start_at::text, ''), \
                coalesce(end_at::text, ''), coalesce(series_id::text, ''), \
                coalesce(recurrence_instance_start::text, ''), \
                coalesce(cancelled_at::text, '')) \
         FROM calendar_events WHERE org_id = $1 ORDER BY id",
    )
    .bind(org)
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

async fn assert_one_blocked_audit(pool: &PgPool, org: Uuid, room_id: Uuid) {
    let rows: Vec<BlockedRow> = sqlx::query_as(
        "SELECT outcome, actor_type, object_type, object_id, request_id, metadata \
         FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked' \
         ORDER BY created_at ASC, id ASC",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 1, "exactly one blocked audit row: {rows:?}");
    assert_eq!(rows[0].0, "blocked");
    assert_eq!(rows[0].1, "guest");
    assert_eq!(rows[0].2.as_deref(), Some("meeting_room"));
    assert_eq!(rows[0].3, Some(room_id));
    assert_eq!(rows[0].4.as_deref(), Some("req-guest-rebuild"));
    assert_eq!(rows[0].5["operation"], "event_update");
}

async fn assert_no_blocked_audit(pool: &PgPool, org: Uuid) {
    let blocked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked'",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(blocked, 0, "an allowed edit writes no blocked audit row");
}

/// The guest edit must be refused with 403, exactly one blocked audit row for
/// `expected_room`, and no change to any event or booking. A series rebuild refusal
/// (`rebooked`) carries the rebooking message on the same `permission_denied` code.
async fn assert_refused_unchanged_audited_once(
    db: &TestDb,
    s: &Series,
    guest: &Caller,
    patch: UpdateEvent,
    expected_room: Uuid,
    rebooked: bool,
) {
    let events_before = events_snapshot(&db.pool, s.org).await;
    let slots_before = slots(&db.pool, s.org).await;
    let result = EventService::new(db.pool.clone())
        .update(guest, s.master, patch)
        .await;
    let refused = if rebooked {
        matches!(result, Err(CalendarError::GuestRoomRebooked))
    } else {
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        )
    };
    assert!(
        refused,
        "the guest edit must be refused with 403, got {result:?}"
    );
    assert_eq!(
        events_snapshot(&db.pool, s.org).await,
        events_before,
        "the refused edit must not change any event"
    );
    assert_eq!(
        slots(&db.pool, s.org).await,
        slots_before,
        "the refused edit must not change any booking"
    );
    assert_one_blocked_audit(&db.pool, s.org, expected_room).await;
}

// ---- P1 to P3: `all` title edits after a member changed one occurrence. ----

#[tokio::test]
async fn p1_guest_all_title_edit_after_moved_occurrence_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    member_this(
        &db.pool,
        &s.member,
        s.master,
        moved_to(K1, "2027-01-11T14:00:00"),
    )
    .await;
    let guest = demote(&db.pool, &s.member).await;
    assert_refused_unchanged_audited_once(
        &db,
        &s,
        &guest,
        scoped("all", None, "Retitled all"),
        s.room_a,
        true,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn p2_guest_all_title_edit_after_room_move_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    member_this(&db.pool, &s.member, s.master, with_room(K1, Some(s.room_b))).await;
    let guest = demote(&db.pool, &s.member).await;
    assert_refused_unchanged_audited_once(
        &db,
        &s,
        &guest,
        scoped("all", None, "Retitled all"),
        s.room_a,
        true,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn p3_guest_all_title_edit_after_room_removed_from_occurrence_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    member_this(&db.pool, &s.member, s.master, with_room(K1, None)).await;
    let guest = demote(&db.pool, &s.member).await;
    assert_refused_unchanged_audited_once(
        &db,
        &s,
        &guest,
        scoped("all", None, "Retitled all"),
        s.room_a,
        true,
    )
    .await;
    db.finish().await;
}

// ---- P4 to P6: `following` title edits whose rebuild rebooks an exception. ----

#[tokio::test]
async fn p4_guest_following_title_edit_with_later_roomless_occurrence_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    member_this(&db.pool, &s.member, s.master, with_room(K3, None)).await;
    let guest = demote(&db.pool, &s.member).await;
    assert_refused_unchanged_audited_once(
        &db,
        &s,
        &guest,
        scoped("following", Some(K1), "Retitled following"),
        s.room_a,
        true,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn p5_guest_following_title_edit_at_roomless_occurrence_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    member_this(&db.pool, &s.member, s.master, with_room(K1, None)).await;
    let guest = demote(&db.pool, &s.member).await;
    assert_refused_unchanged_audited_once(
        &db,
        &s,
        &guest,
        scoped("following", Some(K1), "Retitled following"),
        s.room_a,
        true,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn p6_guest_following_title_edit_at_moved_occurrence_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    member_this(
        &db.pool,
        &s.member,
        s.master,
        moved_to(K1, "2027-01-11T14:00:00"),
    )
    .await;
    let guest = demote(&db.pool, &s.member).await;
    assert_refused_unchanged_audited_once(
        &db,
        &s,
        &guest,
        scoped("following", Some(K1), "Retitled following"),
        s.room_a,
        true,
    )
    .await;
    db.finish().await;
}

// ---- The `rooms` layer: create refuses it for a guest, so becoming it on edit is refused. ----

#[tokio::test]
async fn guest_layer_change_to_rooms_keeping_the_room_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    let guest = demote(&db.pool, &s.member).await;
    let patch = UpdateEvent {
        layer: Some(Some("rooms".to_owned())),
        edit_scope: Some("all".to_owned()),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &s, &guest, patch, s.room_a, false).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_layer_change_to_rooms_without_a_room_before_is_refused() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", false).await;
    let guest = demote(&db.pool, &s.member).await;
    let patch = UpdateEvent {
        layer: Some(Some("rooms".to_owned())),
        room_id: Some(Some(s.room_a.to_string())),
        edit_scope: Some("all".to_owned()),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &s, &guest, patch, s.room_a, false).await;
    db.finish().await;
}

// ---- Shortening books nothing new; an unbounded roomless series holds nothing to book. ----

#[tokio::test]
async fn guest_shortening_the_recurrence_with_scope_all_succeeds() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    let guest = demote(&db.pool, &s.member).await;
    let slots_before = slots(&db.pool, s.org).await;
    assert_eq!(slots_before.len(), 6);

    let patch = UpdateEvent {
        rrule: Some(Some("FREQ=WEEKLY;COUNT=3".to_owned())),
        edit_scope: Some("all".to_owned()),
        ..Default::default()
    };
    EventService::new(db.pool.clone())
        .update(&guest, s.master, patch)
        .await
        .unwrap();

    assert_eq!(slots(&db.pool, s.org).await.as_slice(), &slots_before[..3]);
    let rrule: String = sqlx::query_scalar("SELECT rrule FROM calendar_events WHERE id = $1")
        .bind(s.master)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(rrule, "FREQ=WEEKLY;COUNT=3");
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_title_edit_on_an_unbounded_series_without_a_room_succeeds() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY", false).await;
    let guest = demote(&db.pool, &s.member).await;
    assert!(slots(&db.pool, s.org).await.is_empty());

    let ev = EventService::new(db.pool.clone())
        .update(&guest, s.master, scoped("all", None, "Retitled unbounded"))
        .await
        .unwrap();

    assert_eq!(ev.title, "Retitled unbounded");
    assert_eq!(ev.room_id, None);
    assert!(slots(&db.pool, s.org).await.is_empty());
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_all_title_edit_after_title_only_exception_succeeds() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    let mut retitle = this_at(K1);
    retitle.title = Some(Some("Member retitled one".to_owned()));
    member_this(&db.pool, &s.member, s.master, retitle).await;
    let guest = demote(&db.pool, &s.member).await;
    let slots_before = slots(&db.pool, s.org).await;

    let ev = EventService::new(db.pool.clone())
        .update(&guest, s.master, scoped("all", None, "Retitled all"))
        .await
        .unwrap();

    assert_eq!(ev.title, "Retitled all");
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_no_blocked_audit(&db.pool, s.org).await;
    db.finish().await;
}

// ---- A row that keeps its room but lost the hold row: keeping the room would book anew. ----

#[tokio::test]
async fn guest_single_event_that_lost_its_hold_cannot_be_edited() {
    let db = TestDb::new().await;
    let (org, owner, _g) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Room A").await;
    let room_b = room(&db.pool, &owner, "Room B").await;
    let member_caller = member(&db.pool, org).await;
    let master = EventService::new(db.pool.clone())
        .create(
            &member_caller,
            CreateEvent {
                title: "Booked standup".to_owned(),
                room_id: Some(room_a.to_string()),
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
    let s = Series {
        org,
        room_a,
        room_b,
        master,
        member: member_caller,
    };
    sqlx::query("DELETE FROM room_bookings WHERE org_id = $1")
        .bind(s.org)
        .execute(&db.pool)
        .await
        .unwrap();
    let guest = demote(&db.pool, &s.member).await;
    let patch = UpdateEvent {
        title: Some(Some("Retitled single".to_owned())),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &s, &guest, patch, s.room_a, false).await;
    assert!(slots(&db.pool, s.org).await.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn guest_occurrence_that_lost_its_hold_cannot_be_edited() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    sqlx::query(
        "DELETE FROM room_bookings \
         WHERE org_id = $1 AND recurrence_instance_start = $2::timestamptz",
    )
    .bind(s.org)
    .bind(K1)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(slots(&db.pool, s.org).await.len(), 5);
    let guest = demote(&db.pool, &s.member).await;
    assert_refused_unchanged_audited_once(
        &db,
        &s,
        &guest,
        scoped("this", Some(K1), "Retitled occurrence"),
        s.room_a,
        false,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn guest_exception_that_lost_its_hold_cannot_be_edited() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    let mut retitle = this_at(K1);
    retitle.title = Some(Some("Member retitled one".to_owned()));
    let exception = EventService::new(db.pool.clone())
        .update(&s.member, s.master, retitle)
        .await
        .unwrap();
    sqlx::query("DELETE FROM room_bookings WHERE org_id = $1 AND event_id = $2")
        .bind(s.org)
        .bind(exception.id)
        .execute(&db.pool)
        .await
        .unwrap();
    let guest = demote(&db.pool, &s.member).await;
    let events_before = events_snapshot(&db.pool, s.org).await;
    let slots_before = slots(&db.pool, s.org).await;
    let patch = UpdateEvent {
        title: Some(Some("Retitled exception".to_owned())),
        ..Default::default()
    };
    let result = EventService::new(db.pool.clone())
        .update(&guest, exception.id, patch)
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
    assert_one_blocked_audit(&db.pool, s.org, s.room_a).await;
    db.finish().await;
}

// ---- Adding a room to an endless series is a booking refusal, never a rule error. ----

#[tokio::test]
async fn guest_adding_a_room_to_an_unbounded_series_with_all_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY", false).await;
    let guest = demote(&db.pool, &s.member).await;
    let patch = UpdateEvent {
        room_id: Some(Some(s.room_a.to_string())),
        edit_scope: Some("all".to_owned()),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &s, &guest, patch, s.room_a, false).await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_a_room_to_an_unbounded_series_with_following_is_refused_audited_once() {
    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY", false).await;
    let guest = demote(&db.pool, &s.member).await;
    let patch = UpdateEvent {
        room_id: Some(Some(s.room_a.to_string())),
        edit_scope: Some("following".to_owned()),
        instance_start: Some(K1.to_owned()),
        ..Default::default()
    };
    assert_refused_unchanged_audited_once(&db, &s, &guest, patch, s.room_a, false).await;
    db.finish().await;
}

// ---- The series rebuild refusal says why, with the permission_denied code kept. ----

#[tokio::test]
async fn guest_series_rebuild_refusal_names_the_rebooking() {
    use achilles_core::error::ApiError;
    use achilles_core::error_codes::ErrorCode;

    let db = TestDb::new().await;
    let s = series(&db, "FREQ=WEEKLY;COUNT=6", true).await;
    member_this(
        &db.pool,
        &s.member,
        s.master,
        moved_to(K1, "2027-01-11T14:00:00"),
    )
    .await;
    let guest = demote(&db.pool, &s.member).await;
    let events_before = events_snapshot(&db.pool, s.org).await;
    let slots_before = slots(&db.pool, s.org).await;

    let result = EventService::new(db.pool.clone())
        .update(&guest, s.master, scoped("all", None, "Retitled all"))
        .await;
    let err = result.expect_err("the rebuild must be refused");
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::PermissionDenied);
    assert_eq!(api.status(), 403);
    assert_eq!(
        api.public_message(),
        "This change would book a room again for some occurrences. \
         Edit single occurrences or remove the room."
    );
    assert_eq!(events_snapshot(&db.pool, s.org).await, events_before);
    assert_eq!(slots(&db.pool, s.org).await, slots_before);
    assert_one_blocked_audit(&db.pool, s.org, s.room_a).await;
    db.finish().await;
}
