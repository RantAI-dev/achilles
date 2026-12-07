//! Concurrent room slot-swap: two holders exchanging slots must never surface a 500
//! (deadlock or serialization failure is retried onto a fresh transaction; a genuine
//! overlap maps to `RoomBookingConflict`). The retry cap itself is covered by unit
//! tests in `src/events/retry.rs`; this test only proves the swap never returns 500.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::{
    CalendarError, Caller, CreateEvent, CreateRoom, EventService, RoomService, UpdateEvent,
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
