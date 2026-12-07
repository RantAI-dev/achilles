//! Recurring events against PostgreSQL (docs/calendar-meetings.md "Calendar"). A `following` edit
//! splits the series and moves every later room hold in one transaction, and a clash on any later
//! slot leaves every row exactly as it was and writes one conflict audit row. `this` keeps its hold
//! under the exception, `all` clears exceptions and rebuilds holds, and the cancel scopes free their
//! holds. Written by the lead before the build; do not edit to make them pass.

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, CreateRoom, EventService, RoomService,
    UpdateEvent,
};
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

/// Mondays at 10:00 in Jakarta (UTC+7): the instance keys of a weekly series from 2027-01-04.
const K: [&str; 6] = [
    "2027-01-04T03:00:00.000Z",
    "2027-01-11T03:00:00.000Z",
    "2027-01-18T03:00:00.000Z",
    "2027-01-25T03:00:00.000Z",
    "2027-02-01T03:00:00.000Z",
    "2027-02-08T03:00:00.000Z",
];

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

fn weekly_standup(room_id: Uuid) -> CreateEvent {
    CreateEvent {
        title: "Platform standup".to_owned(),
        room_id: Some(room_id.to_string()),
        is_all_day: Some(false),
        start_local: Some("2027-01-04T10:00:00".to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(60),
        rrule: Some("FREQ=WEEKLY;COUNT=6".to_owned()),
        ..Default::default()
    }
}

fn scoped(scope: &str, instance: Option<&str>) -> (Option<String>, Option<String>) {
    (Some(scope.to_owned()), instance.map(str::to_owned))
}

fn patch(scope: &str, instance: Option<&str>) -> UpdateEvent {
    let (edit_scope, instance_start) = scoped(scope, instance);
    UpdateEvent {
        edit_scope,
        instance_start,
        ..Default::default()
    }
}

fn target(scope: &str, instance: Option<&str>) -> EditTarget {
    let (edit_scope, instance_start) = scoped(scope, instance);
    EditTarget {
        edit_scope,
        instance_start,
    }
}

type EventSnapshot = Vec<(
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
)>;
type HoldSnapshot = Vec<(String, Option<String>, String, String)>;

/// Every event row and every hold of the org, in a stable order, as text.
async fn snapshot(pool: &PgPool, org_id: Uuid) -> (EventSnapshot, HoldSnapshot) {
    let events: EventSnapshot = sqlx::query_as(
        "SELECT id::text, rrule, series_id::text, recurrence_instance_start::text, \
                concat_ws('|', title, room_id::text, start_at::text, end_at::text, \
                          cancelled_at::text, recurrence_end_at::text, updated_at::text) \
         FROM calendar_events WHERE org_id = $1 ORDER BY id",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap();
    let holds: HoldSnapshot = sqlx::query_as(
        "SELECT event_id::text, recurrence_instance_start::text, room_id::text, slot::text \
         FROM room_bookings WHERE org_id = $1 ORDER BY event_id, recurrence_instance_start",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap();
    (events, holds)
}

async fn conflict_audits(pool: &PgPool, org_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_conflict'",
    )
    .bind(org_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// `(event_id, instance key as ISO, room_id)` for every hold of the given events.
async fn holds_of(pool: &PgPool, event_ids: &[Uuid]) -> Vec<(Uuid, Option<String>, Uuid)> {
    sqlx::query_as(
        "SELECT event_id, \
                to_char(recurrence_instance_start AT TIME ZONE 'UTC', \
                        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                room_id \
         FROM room_bookings WHERE event_id = ANY($1) \
         ORDER BY recurrence_instance_start, event_id",
    )
    .bind(event_ids)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_room_series_holds_every_occurrence_and_this_keeps_the_hold_under_the_exception() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    assert_eq!(master.rrule.as_deref(), Some("FREQ=WEEKLY;COUNT=6"));
    assert_eq!(master.series_id, None);
    assert_eq!(master.recurrence_instance_start, None);
    let holds = holds_of(&db.pool, &[master.id]).await;
    assert_eq!(
        holds
            .iter()
            .map(|h| h.1.as_deref().unwrap())
            .collect::<Vec<_>>(),
        K.to_vec()
    );

    // Move the second occurrence to 14:00 the same day.
    let mut moved = patch("this", Some(K[1]));
    moved.start_local = Some(Some("2027-01-11T14:00:00".to_owned()));
    let exception = service.update(&owner, master.id, moved).await.unwrap();
    assert_ne!(exception.id, master.id);
    assert_eq!(exception.series_id, Some(master.id));
    assert_eq!(exception.recurrence_instance_start.as_deref(), Some(K[1]));
    assert_eq!(exception.rrule, None);
    assert_eq!(exception.start_at, "2027-01-11T07:00:00.000Z");

    let master_holds = holds_of(&db.pool, &[master.id]).await;
    assert_eq!(
        master_holds.len(),
        5,
        "the moved occurrence leaves the master"
    );
    assert!(master_holds.iter().all(|h| h.1.as_deref() != Some(K[1])));
    let (slot,): (String,) = sqlx::query_as(
        "SELECT to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM room_bookings WHERE event_id = $1 AND recurrence_instance_start = $2::timestamptz",
    )
    .bind(exception.id)
    .bind(K[1])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(slot, "2027-01-11T07:00:00.000Z");

    // Cancelling one occurrence frees only its hold and leaves a tombstone.
    service
        .cancel_scoped(&owner, master.id, target("this", Some(K[2])))
        .await
        .unwrap();
    service
        .cancel_scoped(&owner, master.id, target("this", Some(K[2])))
        .await
        .unwrap();
    let master_holds = holds_of(&db.pool, &[master.id]).await;
    assert_eq!(master_holds.len(), 4);
    let (tombstones,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM calendar_events \
         WHERE series_id = $1 AND cancelled_at IS NOT NULL AND recurrence_instance_start = $2::timestamptz",
    )
    .bind(master.id)
    .bind(K[2])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        tombstones, 1,
        "a second cancel of the same occurrence writes nothing new"
    );

    // Editing a cancelled occurrence is a conflict, and an instance that is not an occurrence is 400.
    let mut retitle = patch("this", Some(K[2]));
    retitle.title = Some(Some("Moved standup".to_owned()));
    assert!(matches!(
        service.update(&owner, master.id, retitle).await,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));
    let mut off_grid = patch("this", Some("2027-01-05T03:00:00.000Z"));
    off_grid.title = Some(Some("Moved standup".to_owned()));
    match service.update(&owner, master.id, off_grid).await {
        Err(CalendarError::Contacts(ContactsError::Invalid(errors))) => {
            assert_eq!(errors.len(), 1);
            assert_eq!(errors[0].field, "/instanceStart");
        }
        other => panic!("want 400 /instanceStart, got {other:?}"),
    }
    assert_eq!(conflict_audits(&db.pool, org_id).await, 0);

    db.finish().await;
}

#[tokio::test]
async fn following_splits_the_series_and_moves_later_holds_in_one_transaction() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let room_b = room(&db.pool, &owner, "Prambanan").await;
    let rina = member(&db.pool, org_id).await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    // An exception before the split point and a tombstone after it.
    let mut moved = patch("this", Some(K[1]));
    moved.start_local = Some(Some("2027-01-11T14:00:00".to_owned()));
    let before_split = service.update(&owner, master.id, moved).await.unwrap();
    service
        .cancel_scoped(&owner, master.id, target("this", Some(K[4])))
        .await
        .unwrap();

    // Rina holds room B on 2027-02-08 10:30-11:00, inside K[5], which the new series needs. K[4]
    // needs no hold in room B: its tombstone moves to the new series and keeps it cancelled.
    let clash = service
        .create(
            &rina,
            CreateEvent {
                title: "Vendor call".to_owned(),
                room_id: Some(room_b.to_string()),
                is_all_day: Some(false),
                start_local: Some("2027-02-08T10:30:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(30),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let mut to_b = patch("following", Some(K[3]));
    to_b.room_id = Some(Some(room_b.to_string()));
    let before = snapshot(&db.pool, org_id).await;
    let audits_before = conflict_audits(&db.pool, org_id).await;
    let refused = service.update(&owner, master.id, to_b.clone()).await;
    assert!(
        matches!(refused, Err(CalendarError::RoomBookingConflict)),
        "{refused:?}"
    );
    assert_eq!(
        snapshot(&db.pool, org_id).await,
        before,
        "a refused split changes no event row and no hold"
    );
    assert_eq!(conflict_audits(&db.pool, org_id).await, audits_before + 1);

    service.cancel(&rina, clash.id).await.unwrap();
    let new_master = service.update(&owner, master.id, to_b).await.unwrap();
    assert_ne!(new_master.id, master.id);
    assert_eq!(new_master.rrule.as_deref(), Some("FREQ=WEEKLY;COUNT=3"));
    assert_eq!(new_master.room_id, Some(room_b));
    assert_eq!(new_master.start_at, K[3]);
    assert_eq!(new_master.series_id, None);

    let old = service.get(&owner, master.id).await.unwrap();
    assert_eq!(old.rrule.as_deref(), Some("FREQ=WEEKLY;COUNT=3"));

    // Old series: K[0] and K[2] under the master, K[1] under its exception, all in room A.
    let old_holds = holds_of(&db.pool, &[master.id, before_split.id]).await;
    assert_eq!(
        old_holds,
        vec![
            (master.id, Some(K[0].to_owned()), room_a),
            (before_split.id, Some(K[1].to_owned()), room_a),
            (master.id, Some(K[2].to_owned()), room_a),
        ]
    );
    // New series: K[3] and K[5] in room B. K[4] stays cancelled: its tombstone now belongs to the
    // new series, so the split does not bring a cancelled occurrence back.
    let new_holds = holds_of(&db.pool, &[new_master.id]).await;
    assert_eq!(
        new_holds,
        vec![
            (new_master.id, Some(K[3].to_owned()), room_b),
            (new_master.id, Some(K[5].to_owned()), room_b),
        ]
    );
    let (moved_tombstones,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM calendar_events \
         WHERE series_id = $1 AND cancelled_at IS NOT NULL \
           AND recurrence_instance_start = $2::timestamptz",
    )
    .bind(new_master.id)
    .bind(K[4])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(moved_tombstones, 1);
    let (old_after_split,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM calendar_events \
         WHERE series_id = $1 AND recurrence_instance_start >= $2::timestamptz",
    )
    .bind(master.id)
    .bind(K[3])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(old_after_split, 0);

    // `all` on the old series clears its exception and rebuilds its three holds under the master.
    let mut retitle = patch("all", None);
    retitle.title = Some(Some("Platform standup (old room)".to_owned()));
    service.update(&owner, master.id, retitle).await.unwrap();
    assert_eq!(
        holds_of(&db.pool, &[master.id]).await,
        vec![
            (master.id, Some(K[0].to_owned()), room_a),
            (master.id, Some(K[1].to_owned()), room_a),
            (master.id, Some(K[2].to_owned()), room_a),
        ]
    );
    let (exceptions,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM calendar_events WHERE series_id = $1")
            .bind(master.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(exceptions, 0);

    // `following` at occurrence 0 is `all`: the master keeps its id. Cancelling all frees every hold.
    let mut first = patch("following", Some(K[3]));
    first.title = Some(Some("Platform sync".to_owned()));
    let same = service.update(&owner, new_master.id, first).await.unwrap();
    assert_eq!(same.id, new_master.id);
    service
        .cancel_scoped(&owner, new_master.id, target("all", None))
        .await
        .unwrap();
    assert!(holds_of(&db.pool, &[new_master.id]).await.is_empty());

    db.finish().await;
}

#[tokio::test]
async fn an_all_edit_that_clashes_rolls_back_and_cancel_following_caps_the_rule() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let rina = member(&db.pool, org_id).await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    // Rina already holds room A on 2027-01-18 at 11:00, so moving the series an hour later clashes.
    service
        .create(
            &rina,
            CreateEvent {
                title: "Design review".to_owned(),
                room_id: Some(room_a.to_string()),
                is_all_day: Some(false),
                start_local: Some("2027-01-18T11:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mut later = patch("this", Some(K[5]));
    later.title = Some(Some("Last standup".to_owned()));
    service.update(&owner, master.id, later).await.unwrap();

    let before = snapshot(&db.pool, org_id).await;
    let mut shift = patch("all", None);
    shift.start_local = Some(Some("2027-01-04T11:00:00".to_owned()));
    assert!(matches!(
        service.update(&owner, master.id, shift).await,
        Err(CalendarError::RoomBookingConflict)
    ));
    assert_eq!(snapshot(&db.pool, org_id).await, before);
    assert_eq!(conflict_audits(&db.pool, org_id).await, 1);

    // Cancel this and following from K[2]: COUNT=6 becomes COUNT=2, later holds and the K[5]
    // exception go away, and the earlier holds stay.
    service
        .cancel_scoped(&owner, master.id, target("following", Some(K[2])))
        .await
        .unwrap();
    let capped = service.get(&owner, master.id).await.unwrap();
    assert_eq!(capped.rrule.as_deref(), Some("FREQ=WEEKLY;COUNT=2"));
    assert_eq!(
        holds_of(&db.pool, &[master.id]).await,
        vec![
            (master.id, Some(K[0].to_owned()), room_a),
            (master.id, Some(K[1].to_owned()), room_a),
        ]
    );
    let (exceptions,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM calendar_events WHERE series_id = $1")
            .bind(master.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(exceptions, 0);

    db.finish().await;
}

#[tokio::test]
async fn edits_that_keep_the_slots_work_in_an_archived_room_and_moves_into_it_are_refused() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let service = EventService::new(db.pool.clone());
    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    RoomService::new(db.pool.clone())
        .archive(&owner, room_a)
        .await
        .unwrap();
    let before = holds_of(&db.pool, &[master.id]).await;

    // A title change keeps every slot: holds are reconciled, not rebuilt, so no active-room check.
    let mut retitle = patch("all", None);
    retitle.title = Some(Some("Platform standup (archived room)".to_owned()));
    service.update(&owner, master.id, retitle).await.unwrap();
    assert_eq!(holds_of(&db.pool, &[master.id]).await, before);
    let mut one = patch("this", Some(K[2]));
    one.title = Some(Some("Demo day".to_owned()));
    let exception = service.update(&owner, master.id, one).await.unwrap();
    assert_eq!(holds_of(&db.pool, &[exception.id]).await.len(), 1);

    // Moving a slot inside the archived room is refused like a single event's move (409 conflict).
    let mut later = patch("this", Some(K[3]));
    later.start_local = Some(Some("2027-01-25T15:00:00".to_owned()));
    assert!(matches!(
        service.update(&owner, master.id, later).await,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));

    db.finish().await;
}
