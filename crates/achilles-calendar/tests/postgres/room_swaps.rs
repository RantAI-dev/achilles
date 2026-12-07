//! Concurrent room hold moves. Two holders swapping slots in one room, or swapping rooms, never
//! surface a 500: each move either lands or loses with `RoomBookingConflict`. A move between rooms
//! locks both rooms in id order, may leave an archived room, and is refused into an archived (409)
//! or unknown (400 `/roomId`) room. The retry cap is covered by unit tests in `src/events/retry.rs`.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, CreateRoom, EventService, RoomService,
    UpdateEvent,
};
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

async fn member(pool: &PgPool, org_id: Uuid) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(format!("Swap {}", &user_id.to_string()[30..]))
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

async fn room(pool: &PgPool, owner: &Caller) -> Uuid {
    RoomService::new(pool.clone())
        .create(
            owner,
            CreateRoom {
                name: format!("Swap room {}", Uuid::now_v7().simple()),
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

fn timed(title: &str, room_id: Uuid, start_local: &str) -> CreateEvent {
    CreateEvent {
        title: title.to_owned(),
        room_id: Some(room_id.to_string()),
        is_all_day: Some(false),
        start_local: Some(start_local.to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(60),
        ..Default::default()
    }
}

fn move_to(start_local: &str) -> UpdateEvent {
    UpdateEvent {
        start_local: Some(Some(start_local.to_owned())),
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_room_slot_swap_never_returns_500() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let a = member(&db.pool, org_id).await;
    let b = member(&db.pool, org_id).await;
    let service = Arc::new(EventService::new(db.pool.clone()));

    for round in 0..5 {
        // A fresh date per round so leftovers from earlier rounds never collide.
        let day = 15 + round;
        let nine = format!("2026-12-{day:02}T09:00:00");
        let eleven = format!("2026-12-{day:02}T11:00:00");
        let ev_a = service
            .create(&a, timed("Swap A", room_id, &nine))
            .await
            .unwrap();
        let ev_b = service
            .create(&b, timed("Swap B", room_id, &eleven))
            .await
            .unwrap();

        let (a, b) = (a.clone(), b.clone());
        let barrier = Arc::new(Barrier::new(2));
        let (svc_a, svc_b) = (Arc::clone(&service), Arc::clone(&service));
        let (bar_a, bar_b) = (Arc::clone(&barrier), Arc::clone(&barrier));
        let (ra, rb) = tokio::join!(
            tokio::spawn(async move {
                bar_a.wait().await;
                svc_a.update(&a, ev_a.id, move_to(&eleven)).await
            }),
            tokio::spawn(async move {
                bar_b.wait().await;
                svc_b.update(&b, ev_b.id, move_to(&nine)).await
            }),
        );
        let (ra, rb) = (ra.unwrap(), rb.unwrap());
        for result in [&ra, &rb] {
            assert!(
                matches!(result, Ok(_) | Err(CalendarError::RoomBookingConflict)),
                "round {round}: unexpected result {result:?}"
            );
        }
        let holds: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM room_bookings WHERE room_id = $1 AND event_id = ANY($2)",
        )
        .bind(room_id)
        .bind([ev_a.id, ev_b.id])
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(holds, 2, "round {round}: exactly two holds must remain");
    }

    db.finish().await;
}

/// Every room the event holds, across all rooms, so a stale hold left behind shows up.
async fn hold_rooms(pool: &PgPool, event_id: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar("SELECT room_id FROM room_bookings WHERE event_id = $1 ORDER BY room_id")
        .bind(event_id)
        .fetch_all(pool)
        .await
        .unwrap()
}

fn move_room(room_id: Uuid) -> UpdateEvent {
    UpdateEvent {
        room_id: Some(Some(room_id.to_string())),
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_room_exchange_never_returns_500_and_keeps_one_hold_each() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let first = room(&db.pool, &owner).await;
    let second = room(&db.pool, &owner).await;
    let a = member(&db.pool, org_id).await;
    let b = member(&db.pool, org_id).await;
    let service = Arc::new(EventService::new(db.pool.clone()));

    for round in 0..5 {
        let nine = format!("2026-12-{:02}T09:00:00", 15 + round);
        let ev_a = service
            .create(&a, timed("Exchange A", first, &nine))
            .await
            .unwrap();
        let ev_b = service
            .create(&b, timed("Exchange B", second, &nine))
            .await
            .unwrap();

        let (a, b) = (a.clone(), b.clone());
        let barrier = Arc::new(Barrier::new(2));
        let (svc_a, svc_b) = (Arc::clone(&service), Arc::clone(&service));
        let (bar_a, bar_b) = (Arc::clone(&barrier), Arc::clone(&barrier));
        let (ra, rb) = tokio::join!(
            tokio::spawn(async move {
                bar_a.wait().await;
                svc_a.update(&a, ev_a.id, move_room(second)).await
            }),
            tokio::spawn(async move {
                bar_b.wait().await;
                svc_b.update(&b, ev_b.id, move_room(first)).await
            }),
        );
        let (ra, rb) = (ra.unwrap(), rb.unwrap());
        // Both target slots are taken, so whichever move locks first still sees the other hold and
        // loses, and the second then sees the first hold unchanged: both lose, neither with a 500.
        for result in [&ra, &rb] {
            assert!(
                matches!(result, Err(CalendarError::RoomBookingConflict)),
                "round {round}: unexpected result {result:?}"
            );
        }
        assert_eq!(
            hold_rooms(&db.pool, ev_a.id).await,
            vec![first],
            "round {round}"
        );
        assert_eq!(
            hold_rooms(&db.pool, ev_b.id).await,
            vec![second],
            "round {round}"
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn a_hold_leaves_an_archived_room_but_never_enters_one_or_an_unknown_room() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let rooms = RoomService::new(db.pool.clone());
    let a = room(&db.pool, &owner).await;
    let b = room(&db.pool, &owner).await;
    // Run the move both ways round in id order: from the lower id to the higher and back.
    let (low, high) = if a < b { (a, b) } else { (b, a) };
    let organizer = member(&db.pool, org_id).await;
    let service = EventService::new(db.pool.clone());

    for (day, from, to) in [(21, low, high), (23, high, low)] {
        let event = service
            .create(
                &organizer,
                timed("Vendor demo", from, &format!("2026-12-{day}T10:00:00")),
            )
            .await
            .unwrap();
        rooms.archive(&owner, from).await.unwrap();
        let moved = service
            .update(&organizer, event.id, move_room(to))
            .await
            .unwrap();
        assert_eq!(moved.room_id, Some(to));

        rooms.archive(&owner, to).await.unwrap();
        rooms.unarchive(&owner, from).await.unwrap();
        assert_eq!(hold_rooms(&db.pool, event.id).await, vec![to]);
        let back = service
            .update(&organizer, event.id, move_room(from))
            .await
            .unwrap();
        assert_eq!(
            back.room_id,
            Some(from),
            "an active room accepts the hold back"
        );
        let into_archived = service.update(&organizer, event.id, move_room(to)).await;
        assert!(
            matches!(
                into_archived,
                Err(CalendarError::Contacts(ContactsError::Conflict(_)))
            ),
            "into an archived room: {into_archived:?}"
        );
        assert_eq!(
            hold_rooms(&db.pool, event.id).await,
            vec![from],
            "a refused move keeps the old hold"
        );
        rooms.unarchive(&owner, to).await.unwrap();
    }

    let event = service
        .create(&organizer, timed("Budget sync", low, "2026-12-22T10:00:00"))
        .await
        .unwrap();
    let unknown = service
        .update(&organizer, event.id, move_room(Uuid::now_v7()))
        .await;
    match unknown {
        Err(CalendarError::Contacts(ContactsError::Invalid(errors))) => {
            assert_eq!(errors[0].field, "/roomId");
        }
        other => panic!("into an unknown room: {other:?}"),
    }
    assert_eq!(
        hold_rooms(&db.pool, event.id).await,
        vec![low],
        "a refused move keeps the old hold"
    );

    db.finish().await;
}
