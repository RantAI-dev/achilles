//! A guest organizer adding a room to an event they organized is refused, and the refusal
//! writes exactly one `calendar.room_booking_blocked` audit row. The edit runs on a pool with
//! a single connection, so an audit written while the edit transaction still holds that
//! connection (and the series locks) times out acquiring a second one instead of refusing.

use std::str::FromStr as _;
use std::time::Duration;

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

async fn one_connection_pool(db: &TestDb) -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let options = sqlx::postgres::PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db.db_name())
        .options([("synchronous_commit", "off")]);
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        // Only a refusal that asks for a second connection waits this long; a slow machine needs
        // some of it to open the first one.
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options)
        .await
        .unwrap()
}

async fn room(pool: &PgPool, owner: &Caller) -> Uuid {
    RoomService::new(pool.clone())
        .create(
            owner,
            CreateRoom {
                name: format!("Room {}", Uuid::now_v7().simple()),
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

async fn guest_event(pool: &PgPool, guest: &Caller, title: &str, rrule: Option<&str>) -> Uuid {
    EventService::new(pool.clone())
        .create(
            guest,
            CreateEvent {
                title: title.to_owned(),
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

fn room_patch(room_id: Uuid) -> UpdateEvent {
    UpdateEvent {
        room_id: Some(Some(room_id.to_string())),
        ..Default::default()
    }
}

type BlockedRow = (
    String,
    String,
    Option<String>,
    Option<Uuid>,
    Option<String>,
    Value,
);

async fn assert_one_blocked_audit(pool: &PgPool, org_id: Uuid, room_id: Uuid, operation: &str) {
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
    assert_eq!(rows[0].4.as_deref(), Some("req-guest-room"));
    assert_eq!(rows[0].5["operation"], operation);
}

type EventSnapshot = Vec<(String, Option<String>)>;

async fn event_snapshot(pool: &PgPool, org_id: Uuid, ids: &[Uuid]) -> EventSnapshot {
    sqlx::query_as(
        "SELECT title, room_id::text \
         FROM calendar_events WHERE org_id = $1 AND id = ANY($2) ORDER BY id",
    )
    .bind(org_id)
    .bind(ids)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn assert_refused_unchanged_audited_once(
    db: &TestDb,
    org_id: Uuid,
    guest: &Caller,
    event_id: Uuid,
    ids: &[Uuid],
    patch: UpdateEvent,
    room_id: Uuid,
) {
    let before = event_snapshot(&db.pool, org_id, ids).await;
    let holds_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM room_bookings WHERE org_id = $1")
            .bind(org_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();

    let one = one_connection_pool(db).await;
    let result = EventService::new(one.clone())
        .update(guest, event_id, patch)
        .await;
    one.close().await;

    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "guest adding a room must be refused with PermissionDenied, got {result:?}"
    );
    assert_eq!(
        event_snapshot(&db.pool, org_id, ids).await,
        before,
        "the refused edit must not change the event"
    );
    let holds_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM room_bookings WHERE org_id = $1")
            .bind(org_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(holds_after, holds_before, "no room booking may be written");
    assert_one_blocked_audit(&db.pool, org_id, room_id, "event_update").await;
}

#[tokio::test]
async fn guest_adding_a_room_to_a_single_event_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let (org_id, owner, mut guest) = setup_org_and_users(&db.pool).await;
    guest.request_id = Some(RequestId::from_header(Some("req-guest-room")));
    let room_id = room(&db.pool, &owner).await;
    let event_id = guest_event(&db.pool, &guest, "Guest single", None).await;

    assert_refused_unchanged_audited_once(
        &db,
        org_id,
        &guest,
        event_id,
        &[event_id],
        room_patch(room_id),
        room_id,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_a_room_to_an_exception_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let (org_id, owner, mut guest) = setup_org_and_users(&db.pool).await;
    guest.request_id = Some(RequestId::from_header(Some("req-guest-room")));
    let room_id = room(&db.pool, &owner).await;
    let master_id = guest_event(
        &db.pool,
        &guest,
        "Guest series",
        Some("FREQ=WEEKLY;COUNT=6"),
    )
    .await;
    // A guest organizer may retitle one occurrence without a room; that writes the exception
    // this test then addresses directly.
    let mut retitle = UpdateEvent {
        edit_scope: Some("this".to_owned()),
        instance_start: Some(K1.to_owned()),
        ..Default::default()
    };
    retitle.title = Some(Some("Guest exception".to_owned()));
    let exception = EventService::new(db.pool.clone())
        .update(&guest, master_id, retitle)
        .await
        .unwrap();

    assert_refused_unchanged_audited_once(
        &db,
        org_id,
        &guest,
        exception.id,
        &[master_id, exception.id],
        room_patch(room_id),
        room_id,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_a_room_with_scope_all_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let (org_id, owner, mut guest) = setup_org_and_users(&db.pool).await;
    guest.request_id = Some(RequestId::from_header(Some("req-guest-room")));
    let room_id = room(&db.pool, &owner).await;
    let master_id = guest_event(
        &db.pool,
        &guest,
        "Guest series",
        Some("FREQ=WEEKLY;COUNT=6"),
    )
    .await;

    let mut patch = room_patch(room_id);
    patch.edit_scope = Some("all".to_owned());
    assert_refused_unchanged_audited_once(
        &db,
        org_id,
        &guest,
        master_id,
        &[master_id],
        patch,
        room_id,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_a_room_with_scope_this_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let (org_id, owner, mut guest) = setup_org_and_users(&db.pool).await;
    guest.request_id = Some(RequestId::from_header(Some("req-guest-room")));
    let room_id = room(&db.pool, &owner).await;
    let master_id = guest_event(
        &db.pool,
        &guest,
        "Guest series",
        Some("FREQ=WEEKLY;COUNT=6"),
    )
    .await;

    let mut patch = room_patch(room_id);
    patch.edit_scope = Some("this".to_owned());
    patch.instance_start = Some(K1.to_owned());
    assert_refused_unchanged_audited_once(
        &db,
        org_id,
        &guest,
        master_id,
        &[master_id],
        patch,
        room_id,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_a_room_with_scope_following_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let (org_id, owner, mut guest) = setup_org_and_users(&db.pool).await;
    guest.request_id = Some(RequestId::from_header(Some("req-guest-room")));
    let room_id = room(&db.pool, &owner).await;
    let master_id = guest_event(
        &db.pool,
        &guest,
        "Guest series",
        Some("FREQ=WEEKLY;COUNT=6"),
    )
    .await;

    let mut patch = room_patch(room_id);
    patch.edit_scope = Some("following".to_owned());
    patch.instance_start = Some(K2.to_owned());
    assert_refused_unchanged_audited_once(
        &db,
        org_id,
        &guest,
        master_id,
        &[master_id],
        patch,
        room_id,
    )
    .await;
    db.finish().await;
}

#[tokio::test]
async fn guest_creating_an_event_with_a_room_is_refused_and_audited_once() {
    let db = TestDb::new().await;
    let (org_id, owner, mut guest) = setup_org_and_users(&db.pool).await;
    guest.request_id = Some(RequestId::from_header(Some("req-guest-room")));
    let room_id = room(&db.pool, &owner).await;

    let one = one_connection_pool(&db).await;
    let result = EventService::new(one.clone())
        .create(
            &guest,
            CreateEvent {
                title: "Guest booking".to_owned(),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                room_id: Some(room_id.to_string()),
                ..Default::default()
            },
        )
        .await;
    one.close().await;

    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "a guest booking a room must be refused, got {result:?}"
    );
    assert_one_blocked_audit(&db.pool, org_id, room_id, "event_create").await;
    db.finish().await;
}

#[tokio::test]
async fn guest_adding_an_attendee_is_refused_without_an_audit_row() {
    let db = TestDb::new().await;
    let (org_id, owner, guest) = setup_org_and_users(&db.pool).await;
    let event_id = guest_event(&db.pool, &guest, "Guest single", None).await;

    let one = one_connection_pool(&db).await;
    let result = EventService::new(one.clone())
        .update(
            &guest,
            event_id,
            UpdateEvent {
                attendee_ids: Some(Some(vec![owner.user_id.to_string()])),
                ..Default::default()
            },
        )
        .await;
    one.close().await;

    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "a guest adding an attendee must be refused, got {result:?}"
    );
    let blocked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(blocked, 0, "only a room booking is audited");
    db.finish().await;
}
