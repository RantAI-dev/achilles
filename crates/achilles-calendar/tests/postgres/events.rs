//! Events, room holds and availability against PostgreSQL. Written by the lead before the build;
//! do not edit to make them pass.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use achilles_auth::OrgRole;
use achilles_calendar::{
    AvailabilityService, AvailabilityStatus, CalendarError, Caller, CreateEvent, CreateRoom,
    EventService, RoomService, UpdateEvent,
};
use achilles_core::meetings::{AvailabilityError, BoxFuture, LiveMeetingAvailability};
use serde_json::Value;
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

/// A member of `org_id` with `role`, signed in as a `Caller`.
async fn member(pool: &PgPool, org_id: Uuid, role: &str) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(format!("Member {}", &user_id.to_string()[30..]))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    let role = match role {
        "owner" => OrgRole::Owner,
        "admin" => OrgRole::Admin,
        "guest" => OrgRole::Guest,
        _ => OrgRole::Member,
    };
    Caller {
        user_id,
        org_id,
        role,
        request_id: None,
    }
}

/// One team with `lead` as lead and every caller in `members` (the lead included) on it.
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

fn timed(title: &str, room_id: Option<Uuid>, start_local: &str, minutes: i64) -> CreateEvent {
    CreateEvent {
        title: title.to_owned(),
        room_id: room_id.map(|id| id.to_string()),
        is_all_day: Some(false),
        start_local: Some(start_local.to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(minutes),
        ..Default::default()
    }
}

/// Now, without jiff's `std` feature (the workspace leaves it off).
fn now() -> jiff::Timestamp {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    jiff::Timestamp::from_second(i64::try_from(secs).unwrap()).unwrap()
}

/// The wall clock `minutes` from now in UTC, to the minute.
fn utc_wall_clock(minutes: i64) -> String {
    let now = now() + jiff::SignedDuration::from_mins(minutes);
    let dt = now.to_zoned(jiff::tz::TimeZone::UTC).datetime();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:00",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute()
    )
}

async fn count(pool: &PgPool, sql: &'static str, id: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ten_simultaneous_bookings_of_one_slot_leave_exactly_one_hold() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let mut callers = Vec::new();
    for _ in 0..10 {
        callers.push(member(&db.pool, org_id, "member").await);
    }

    let barrier = Arc::new(Barrier::new(callers.len()));
    let mut tasks = Vec::new();
    for (i, caller) in callers.into_iter().enumerate() {
        let service = EventService::new(db.pool.clone());
        let barrier = Arc::clone(&barrier);
        tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            service
                .create(
                    &caller,
                    timed(
                        &format!("Standup {i}"),
                        Some(room_id),
                        "2026-12-14T09:00:00",
                        30,
                    ),
                )
                .await
        }));
    }
    let mut won = 0;
    let mut refused = 0;
    for task in tasks {
        match task.await.unwrap() {
            Ok(event) => {
                assert_eq!(event.room_id, Some(room_id));
                won += 1;
            }
            Err(CalendarError::RoomBookingConflict) => refused += 1,
            Err(other) => panic!("a refused booking must be a conflict, got {other:?}"),
        }
    }
    assert_eq!((won, refused), (1, 9));

    let holds = count(
        &db.pool,
        "SELECT count(*) FROM room_bookings WHERE room_id = $1",
        room_id,
    )
    .await;
    let events = count(
        &db.pool,
        "SELECT count(*) FROM calendar_events WHERE room_id = $1",
        room_id,
    )
    .await;
    let attendees = count(
        &db.pool,
        "SELECT count(*) FROM calendar_event_attendees a JOIN calendar_events e ON e.id = a.event_id \
         WHERE e.room_id = $1",
        room_id,
    )
    .await;
    assert_eq!((holds, events, attendees), (1, 1, 1));

    type AuditRow = (String, Option<String>, Option<Uuid>, Value);
    let rows: Vec<AuditRow> = sqlx::query_as(
        "SELECT outcome, object_type, object_id, metadata FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_conflict'",
    )
    .bind(org_id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 9);
    for (outcome, object_type, object_id, metadata) in rows {
        assert_eq!(outcome, "denied");
        assert_eq!(object_type.as_deref(), Some("meeting_room"));
        assert_eq!(object_id, Some(room_id));
        assert_eq!(metadata["operation"], "create");
    }
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_simultaneous_moves_into_one_slot_leave_the_loser_where_it_was() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let a = member(&db.pool, org_id, "member").await;
    let b = member(&db.pool, org_id, "member").await;
    let service = EventService::new(db.pool.clone());
    let ev_a = service
        .create(
            &a,
            timed("Roadmap", Some(room_id), "2026-12-15T09:00:00", 60),
        )
        .await
        .unwrap();
    let ev_b = service
        .create(
            &b,
            timed("Hiring", Some(room_id), "2026-12-15T11:00:00", 60),
        )
        .await
        .unwrap();
    let to_ten = || UpdateEvent {
        start_local: Some(Some("2026-12-15T10:00:00".to_owned())),
        ..Default::default()
    };
    let (ra, rb) = tokio::join!(
        service.update(&a, ev_a.id, to_ten()),
        service.update(&b, ev_b.id, to_ten())
    );
    let results = [&ra, &rb];
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(r, Err(CalendarError::RoomBookingConflict)))
            .count(),
        1
    );
    let (loser, old_start) = if ra.is_ok() {
        (ev_b.id, "2026-12-15T04:00:00+00")
    } else {
        (ev_a.id, "2026-12-15T02:00:00+00")
    };
    let slot: String = sqlx::query_scalar(
        "SELECT to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"+00\"') \
         FROM room_bookings WHERE event_id = $1",
    )
    .bind(loser)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(slot, old_start);
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM room_bookings WHERE room_id = $1",
            room_id
        )
        .await,
        2
    );
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_racing_a_move_never_leaves_a_hold_on_a_cancelled_event() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let organizer = member(&db.pool, org_id, "member").await;
    let service = EventService::new(db.pool.clone());
    for round in 0..8 {
        let ev = service
            .create(
                &organizer,
                timed(
                    &format!("Retro {round}"),
                    Some(room_id),
                    &format!("2026-12-{:02}T09:00:00", 1 + round),
                    60,
                ),
            )
            .await
            .unwrap();
        let barrier = Barrier::new(2);
        let (cancelled, moved) = tokio::join!(
            async {
                barrier.wait().await;
                service.cancel(&organizer, ev.id).await
            },
            async {
                barrier.wait().await;
                service
                    .update(
                        &organizer,
                        ev.id,
                        UpdateEvent {
                            start_local: Some(Some(format!("2026-12-{:02}T13:00:00", 1 + round))),
                            ..Default::default()
                        },
                    )
                    .await
            }
        );
        cancelled.unwrap();
        // The move either ran first (Ok) or found the event cancelled (409 conflict).
        match moved {
            Ok(_) | Err(CalendarError::Contacts(achilles_calendar::ContactsError::Conflict(_))) => {
            }
            Err(other) => panic!("unexpected error from the racing move: {other:?}"),
        }
        let holds = count(
            &db.pool,
            "SELECT count(*) FROM room_bookings WHERE event_id = $1",
            ev.id,
        )
        .await;
        assert_eq!(
            holds, 0,
            "round {round}: a cancelled event kept its room hold"
        );
    }
    db.finish().await;
}

/// Lists `in_meeting` users and counts how often it is asked.
struct FakeLive {
    in_meeting: Vec<Uuid>,
    fail: bool,
    calls: AtomicUsize,
}

impl LiveMeetingAvailability for FakeLive {
    fn users_in_meeting<'a>(
        &'a self,
        _org_id: Uuid,
        user_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, AvailabilityError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let fail = self.fail;
        let found: Vec<Uuid> = user_ids
            .iter()
            .copied()
            .filter(|id| self.in_meeting.contains(id))
            .collect();
        Box::pin(async move {
            if fail {
                Err(AvailabilityError("media plane unreachable".to_owned()))
            } else {
                Ok(found)
            }
        })
    }
}

#[tokio::test]
async fn availability_orders_ooo_before_live_meetings_and_asks_the_port_only_when_it_matters() {
    let db = TestDb::new().await;
    let (org_id, _owner, _guest) = setup_org_and_users(&db.pool).await;
    let viewer = member(&db.pool, org_id, "member").await;
    let away = member(&db.pool, org_id, "member").await;
    let live = member(&db.pool, org_id, "member").await;
    let busy = member(&db.pool, org_id, "member").await;
    let stranger = member(&db.pool, org_id, "member").await;
    team(&db.pool, org_id, &viewer, &[&viewer, &away, &live, &busy]).await;
    let events = EventService::new(db.pool.clone());
    sqlx::query("UPDATE org_members SET time_zone = 'UTC' WHERE user_id = $1")
        .bind(away.user_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let today = now().to_zoned(jiff::tz::TimeZone::UTC).date();
    events
        .create(
            &away,
            CreateEvent {
                title: "Leave".to_owned(),
                kind: Some("ooo".to_owned()),
                is_all_day: Some(true),
                start_on: Some(today.yesterday().unwrap().to_string()),
                end_on: Some(today.tomorrow().unwrap().to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    events
        .create(
            &busy,
            CreateEvent {
                time_zone: Some("UTC".to_owned()),
                ..timed("Interview loop", None, &utc_wall_clock(-30), 120)
            },
        )
        .await
        .unwrap();

    let fake = Arc::new(FakeLive {
        in_meeting: vec![away.user_id, live.user_id, busy.user_id, stranger.user_id],
        fail: false,
        calls: AtomicUsize::new(0),
    });
    let service = AvailabilityService::new(db.pool.clone(), fake.clone());
    assert_eq!(
        service.status(&viewer, away.user_id).await.unwrap(),
        AvailabilityStatus::Ooo
    );
    assert_eq!(
        service.status(&viewer, stranger.user_id).await.unwrap(),
        AvailabilityStatus::Unknown
    );
    assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        service.status(&viewer, live.user_id).await.unwrap(),
        AvailabilityStatus::InMeeting
    );
    assert_eq!(
        service.status(&viewer, busy.user_id).await.unwrap(),
        AvailabilityStatus::InMeeting
    );
    assert_eq!(fake.calls.load(Ordering::SeqCst), 2);

    let quiet = AvailabilityService::new(
        db.pool.clone(),
        Arc::new(FakeLive {
            in_meeting: Vec::new(),
            fail: false,
            calls: AtomicUsize::new(0),
        }),
    );
    assert_eq!(
        quiet.status(&viewer, busy.user_id).await.unwrap(),
        AvailabilityStatus::Busy
    );
    assert_eq!(
        quiet.status(&viewer, live.user_id).await.unwrap(),
        AvailabilityStatus::Available
    );

    let broken = AvailabilityService::new(
        db.pool.clone(),
        Arc::new(FakeLive {
            in_meeting: Vec::new(),
            fail: true,
            calls: AtomicUsize::new(0),
        }),
    );
    assert!(matches!(
        broken.status(&viewer, live.user_id).await,
        Err(CalendarError::Availability(_))
    ));
    db.finish().await;
}
