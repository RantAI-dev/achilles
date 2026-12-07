//! `following` splits keep cancellation tombstones at or after the split: a tombstone moves to the
//! new series and stays cancelled, so the split neither brings the occurrence back nor rebuilds its
//! room hold. `all` edits that run inside a split keep the same guarantees.

use achilles_calendar::events::EditTarget;
use achilles_calendar::{
    Caller, CreateEvent, CreateRoom, EventService, ListEventsQuery, RoomService, UpdateEvent,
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

/// `(id, recurrence_instance_start as ISO, cancelled_at as ISO)` for every exception of a series.
async fn exception_rows(
    pool: &PgPool,
    series_id: Uuid,
) -> Vec<(Uuid, Option<String>, Option<String>)> {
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

fn target(scope: &str, instance: &str) -> EditTarget {
    EditTarget {
        edit_scope: Some(scope.to_owned()),
        instance_start: Some(instance.to_owned()),
    }
}

#[tokio::test]
async fn following_split_moves_a_later_tombstone_to_the_new_series_and_keeps_it_cancelled() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    service
        .cancel_scoped(&owner, master.id, target("this", K[4]))
        .await
        .unwrap();

    let mut retitle = patch("following", Some(K[3]));
    retitle.title = Some(Some("Platform standup (split)".to_owned()));
    let new_master = service.update(&owner, master.id, retitle).await.unwrap();
    assert_ne!(new_master.id, master.id, "the split creates a new series");

    // The tombstone now belongs to the new series and is still cancelled.
    let new_exceptions = exception_rows(&db.pool, new_master.id).await;
    assert_eq!(
        new_exceptions.len(),
        1,
        "one tombstone under the new series"
    );
    assert_eq!(new_exceptions[0].1.as_deref(), Some(K[4]));
    assert!(
        new_exceptions[0].2.is_some(),
        "the re-parented row is still a tombstone"
    );
    assert!(
        exception_rows(&db.pool, master.id).await.is_empty(),
        "the old series keeps no exception rows"
    );

    // Occurrence 4 has no room hold; the new series holds occurrences 3 and 5.
    let new_holds = holds_of(&db.pool, &[new_master.id]).await;
    assert_eq!(
        new_holds.iter().map(|h| h.1.clone()).collect::<Vec<_>>(),
        vec![Some(K[3].to_owned()), Some(K[5].to_owned())],
    );
    assert!(new_holds.iter().all(|h| h.2 == room_a));

    // A window read over occurrence 4 shows the series without it.
    let page = service
        .list(
            &owner,
            ListEventsQuery::parse(
                Some("2027-01-25T00:00:00.000Z"),
                Some("2027-02-15T00:00:00.000Z"),
                None,
                None,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    let starts: Vec<&str> = page.data.iter().map(|e| e.start_at.as_str()).collect();
    assert!(
        starts.contains(&K[3]) && starts.contains(&K[5]),
        "the window shows occurrences 3 and 5: {starts:?}"
    );
    assert!(
        !starts.contains(&K[4]),
        "the window does not show cancelled occurrence 4: {starts:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn all_inside_a_series_with_a_live_exception_and_a_tombstone_restores_the_exception_slot() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    let mut moved = patch("this", Some(K[1]));
    moved.start_local = Some(Some("2027-01-11T14:00:00".to_owned()));
    let live = service.update(&owner, master.id, moved).await.unwrap();
    service
        .cancel_scoped(&owner, master.id, target("this", K[2]))
        .await
        .unwrap();

    let mut retitle = patch("all", None);
    retitle.title = Some(Some("Platform standup (all)".to_owned()));
    service.update(&owner, master.id, retitle).await.unwrap();

    // The live exception is gone; occurrence 1 is back under the master at 10:00.
    let exceptions = exception_rows(&db.pool, master.id).await;
    assert_eq!(exceptions.len(), 1, "only the tombstone remains");
    assert_eq!(exceptions[0].1.as_deref(), Some(K[2]));
    assert!(
        exceptions[0].2.is_some(),
        "the remaining row is a tombstone"
    );
    let (live_rows,): (i64,) = sqlx::query_as("SELECT count(*) FROM calendar_events WHERE id = $1")
        .bind(live.id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(live_rows, 0, "the live exception row is deleted");

    let holds = holds_of(&db.pool, &[master.id, live.id]).await;
    assert_eq!(holds.len(), 5, "five slots: occurrence 2 is cancelled");
    assert!(
        holds.iter().all(|h| h.0 == master.id),
        "every hold belongs to the master"
    );
    assert!(
        holds
            .iter()
            .any(|h| h.1.as_deref() == Some(K[1]) && h.2 == room_a),
        "occurrence 1 holds the room again"
    );
    assert!(
        holds.iter().all(|h| h.1.as_deref() != Some(K[2])),
        "occurrence 2 has no hold"
    );

    db.finish().await;
}

#[tokio::test]
async fn following_at_the_first_occurrence_runs_all_and_keeps_the_tombstone() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    service
        .cancel_scoped(&owner, master.id, target("this", K[2]))
        .await
        .unwrap();

    let mut retitle = patch("following", Some(K[0]));
    retitle.title = Some(Some("Platform standup (first)".to_owned()));
    let updated = service.update(&owner, master.id, retitle).await.unwrap();
    assert_eq!(
        updated.id, master.id,
        "a split at the first occurrence keeps the master id"
    );

    let exceptions = exception_rows(&db.pool, master.id).await;
    assert_eq!(exceptions.len(), 1, "the tombstone survives");
    assert_eq!(exceptions[0].1.as_deref(), Some(K[2]));
    assert!(
        exceptions[0].2.is_some(),
        "the remaining row is a tombstone"
    );

    let holds = holds_of(&db.pool, &[master.id]).await;
    assert_eq!(holds.len(), 5, "five slots: occurrence 2 is cancelled");
    assert!(
        holds.iter().all(|h| h.1.as_deref() != Some(K[2])),
        "occurrence 2 has no hold"
    );

    db.finish().await;
}

#[tokio::test]
async fn following_split_that_moves_the_time_deletes_a_tombstone_the_new_series_no_longer_has() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner, "Borobudur").await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(room_a))
        .await
        .unwrap();
    service
        .cancel_scoped(&owner, master.id, target("this", K[4]))
        .await
        .unwrap();

    // The new series moves from 10:00 to 11:00, so K[4] (10:00 on 2027-02-01) is no longer one of
    // its occurrences: the tombstone has nothing left to hide and goes, and 11:00 that day is held.
    let mut later = patch("following", Some(K[3]));
    later.start_local = Some(Some("2027-01-25T11:00:00".to_owned()));
    let new_master = service.update(&owner, master.id, later).await.unwrap();
    assert_ne!(new_master.id, master.id, "the split creates a new series");
    assert_eq!(new_master.start_at, "2027-01-25T04:00:00.000Z");

    assert!(
        exception_rows(&db.pool, master.id).await.is_empty(),
        "no exception is left under the old series"
    );
    assert!(
        exception_rows(&db.pool, new_master.id).await.is_empty(),
        "the stale tombstone is not moved to the new series"
    );
    assert_eq!(
        holds_of(&db.pool, &[new_master.id]).await,
        vec![
            (
                new_master.id,
                Some("2027-01-25T04:00:00.000Z".to_owned()),
                room_a
            ),
            (
                new_master.id,
                Some("2027-02-01T04:00:00.000Z".to_owned()),
                room_a
            ),
            (
                new_master.id,
                Some("2027-02-08T04:00:00.000Z".to_owned()),
                room_a
            ),
        ],
        "the new series holds every one of its occurrences"
    );
    assert_eq!(
        holds_of(&db.pool, &[master.id]).await,
        vec![
            (master.id, Some(K[0].to_owned()), room_a),
            (master.id, Some(K[1].to_owned()), room_a),
            (master.id, Some(K[2].to_owned()), room_a),
        ],
        "the old series keeps the holds before the split"
    );

    db.finish().await;
}
