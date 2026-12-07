//! `all` edits keep cancellation tombstones: the cancelled occurrence stays hidden, its room
//! slot is never rebuilt, and only tombstones that stop being occurrences are pruned.

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{Caller, CreateEvent, CreateRoom, EventService, RoomService, UpdateEvent};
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

async fn exception_rows(
    pool: &PgPool,
    series_id: Uuid,
) -> Vec<(Uuid, Option<String>, Option<String>)> {
    // (id, recurrence_instance_start as ISO, cancelled_at as ISO)
    sqlx::query_as(
        "SELECT id, \
                to_char(recurrence_instance_start AT TIME ZONE 'UTC', \
                        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(cancelled_at AT TIME ZONE 'UTC', \
                        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM calendar_events WHERE series_id = $1 ORDER BY recurrence_instance_start",
    )
    .bind(series_id)
    .fetch_all(pool)
    .await
    .unwrap()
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

fn patch(scope: &str, instance: Option<&str>) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some(scope.to_owned()),
        instance_start: instance.map(str::to_owned),
        ..Default::default()
    }
}

#[tokio::test]
async fn an_all_retitle_keeps_the_tombstone_hides_its_occurrence_and_spares_the_other_booking() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let rina = member(&db.pool, org_id).await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();

    service
        .cancel_scoped(
            &owner,
            master.id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[2].to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(holds_of(&db.pool, &[master.id]).await.len(), 5);

    // Another user books the freed slot (2027-01-18 10:00 Jakarta for one hour).
    let clash = service
        .create(
            &rina,
            CreateEvent {
                title: "Vendor call".to_owned(),
                room_id: Some(room_a.to_string()),
                is_all_day: Some(false),
                start_local: Some("2027-01-18T10:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let mut retitle = patch("all", None);
    retitle.title = Some(Some("Platform standup (renamed)".to_owned()));
    let updated = service
        .update(&owner, master.id, retitle)
        .await
        .expect("an `all` retitle must not rebuild the cancelled occurrence's hold");
    assert_eq!(
        updated.title, "Platform standup (renamed)",
        "the master itself is retitled"
    );

    // The tombstone is still there, the series holds five slots without K[2] ...
    let exceptions = exception_rows(&db.pool, master.id).await;
    assert_eq!(exceptions.len(), 1, "the tombstone survives the `all` edit");
    assert_eq!(exceptions[0].1.as_deref(), Some(K[2]));
    assert!(
        exceptions[0].2.is_some(),
        "the surviving row is a tombstone"
    );
    let master_holds = holds_of(&db.pool, &[master.id]).await;
    assert_eq!(master_holds.len(), 5, "the series holds five slots");
    assert!(
        master_holds.iter().all(|h| h.1.as_deref() != Some(K[2])),
        "occurrence 2 has no hold"
    );

    // ... and the other user's booking on that exact slot is intact.
    let clash_holds = holds_of(&db.pool, &[clash.id, master.id]).await;
    let clash_hold = clash_holds.iter().find(|h| h.0 == clash.id).unwrap();
    assert_eq!(clash_hold.2, room_a, "the other user's booking is intact");

    db.finish().await;
}

#[tokio::test]
async fn a_series_shift_prunes_the_tombstone_and_moving_back_does_not_hide_the_occurrence_again() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let _member = member(&db.pool, org_id).await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    service
        .cancel_scoped(
            &owner,
            master.id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[2].to_owned()),
            },
        )
        .await
        .unwrap();

    // Move the whole series 30 minutes later: the tombstone's instant (10:00) is no longer an
    // occurrence, so the tombstone is pruned.
    let mut later = patch("all", None);
    later.start_local = Some(Some("2027-01-04T10:30:00".to_owned()));
    service.update(&owner, master.id, later).await.unwrap();
    assert!(
        exception_rows(&db.pool, master.id).await.is_empty(),
        "the stale tombstone is pruned"
    );
    assert_eq!(holds_of(&db.pool, &[master.id]).await.len(), 6);

    // Move it back: occurrence 2 is an ordinary occurrence again, hold and all.
    let mut back = patch("all", None);
    back.start_local = Some(Some("2027-01-04T10:00:00".to_owned()));
    service.update(&owner, master.id, back).await.unwrap();
    assert!(
        exception_rows(&db.pool, master.id).await.is_empty(),
        "the pruned tombstone does not come back"
    );
    let holds = holds_of(&db.pool, &[master.id]).await;
    assert_eq!(holds.len(), 6);
    assert_eq!(
        holds
            .iter()
            .map(|h| h.1.as_deref().unwrap())
            .collect::<Vec<_>>(),
        K.to_vec()
    );

    db.finish().await;
}

#[tokio::test]
async fn clearing_the_rule_with_all_deletes_every_exception_including_tombstones() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let _member = member(&db.pool, org_id).await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    service
        .cancel_scoped(
            &owner,
            master.id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[2].to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(exception_rows(&db.pool, master.id).await.len(), 1);

    let mut single = patch("all", None);
    single.rrule = Some(None);
    let updated = service.update(&owner, master.id, single).await.unwrap();
    assert_eq!(updated.rrule, None);
    assert!(
        exception_rows(&db.pool, master.id).await.is_empty(),
        "no exception rows remain, tombstones included"
    );

    db.finish().await;
}
