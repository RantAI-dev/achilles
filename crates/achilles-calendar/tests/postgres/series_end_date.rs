//! A series edit that moves the start without sending a new rule keeps the last day of the
//! series: the stored UNTIL is recomputed from that day at the new start, for `all` and for
//! `following`, including timed to all-day and back.

use achilles_calendar::{
    CalendarEvent, Caller, CreateEvent, CreateRoom, EventService, ListEventsQuery, RoomService,
    UpdateEvent,
};
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

const WEEKLY_A: &str = "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z";

fn weekly_jakarta() -> CreateEvent {
    CreateEvent {
        title: "Platform standup".to_owned(),
        is_all_day: Some(false),
        start_local: Some("2027-01-04T10:00:00".to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(60),
        rrule: Some(WEEKLY_A.to_owned()),
        ..Default::default()
    }
}

fn timed_all(start_local: &str) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("all".to_owned()),
        start_local: Some(Some(start_local.to_owned())),
        ..Default::default()
    }
}

fn timed_following(instance_start: &str, start_local: &str) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("following".to_owned()),
        instance_start: Some(instance_start.to_owned()),
        start_local: Some(Some(start_local.to_owned())),
        ..Default::default()
    }
}

fn to_all_day(edit_scope: &str, instance_start: Option<&str>, on: &str) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some(edit_scope.to_owned()),
        instance_start: instance_start.map(str::to_owned),
        is_all_day: Some(Some(true)),
        start_on: Some(Some(on.to_owned())),
        end_on: Some(Some(on.to_owned())),
        ..Default::default()
    }
}

/// The listed occurrences of one series (its master row plus any exception rows) in a
/// January to March 2027 window.
async fn occurrences(
    service: &EventService,
    owner: &Caller,
    master_id: Uuid,
) -> Vec<CalendarEvent> {
    let query = ListEventsQuery::parse(
        Some("2027-01-01T00:00:00.000Z"),
        Some("2027-03-01T00:00:00.000Z"),
        Some("200"),
        None,
    )
    .unwrap();
    service
        .list(owner, query)
        .await
        .unwrap()
        .data
        .into_iter()
        .filter(|e| e.id == master_id || e.series_id == Some(master_id))
        .collect()
}

fn starts(occs: &[CalendarEvent]) -> Vec<String> {
    occs.iter().map(|e| e.start_at.clone()).collect()
}

fn start_ons(occs: &[CalendarEvent]) -> Vec<Option<String>> {
    occs.iter().map(|e| e.start_on.clone()).collect()
}

async fn stored_rrule(service: &EventService, owner: &Caller, id: Uuid) -> Option<String> {
    service.get(owner, id).await.unwrap().rrule
}

#[tokio::test]
async fn row_a_moving_a_timed_series_later_keeps_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service.create(&owner, weekly_jakarta()).await.unwrap();

    let updated = service
        .update(&owner, master.id, timed_all("2027-01-04T15:00:00"))
        .await
        .unwrap();
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z")
    );
    assert_eq!(
        stored_rrule(&service, &owner, master.id).await.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z")
    );
    let occs = occurrences(&service, &owner, master.id).await;
    assert_eq!(
        starts(&occs),
        vec![
            "2027-01-04T08:00:00.000Z".to_owned(),
            "2027-01-11T08:00:00.000Z".to_owned(),
            "2027-01-18T08:00:00.000Z".to_owned(),
            "2027-01-25T08:00:00.000Z".to_owned(),
        ]
    );
    let last = occs.last().unwrap();
    assert_eq!(last.start_local.as_deref(), Some("2027-01-25T15:00:00"));

    db.finish().await;
}

#[tokio::test]
async fn row_b_moving_a_timed_series_earlier_keeps_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service.create(&owner, weekly_jakarta()).await.unwrap();

    let updated = service
        .update(&owner, master.id, timed_all("2027-01-04T08:00:00"))
        .await
        .unwrap();
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T010000Z")
    );
    let occs = occurrences(&service, &owner, master.id).await;
    assert_eq!(occs.len(), 4);
    assert_eq!(starts(&occs).last().unwrap(), "2027-01-25T01:00:00.000Z");

    db.finish().await;
}

#[tokio::test]
async fn row_h_a_title_only_edit_keeps_the_stored_rule() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service.create(&owner, weekly_jakarta()).await.unwrap();

    let patch = UpdateEvent {
        edit_scope: Some("all".to_owned()),
        title: Some(Some("Platform standup (new time)".to_owned())),
        ..Default::default()
    };
    let updated = service.update(&owner, master.id, patch).await.unwrap();
    assert_eq!(updated.rrule.as_deref(), Some(WEEKLY_A));
    let occs = occurrences(&service, &owner, master.id).await;
    assert_eq!(occs.len(), 4);
    assert_eq!(starts(&occs).last().unwrap(), "2027-01-25T03:00:00.000Z");

    db.finish().await;
}

#[tokio::test]
async fn row_c_a_following_split_moved_later_keeps_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service.create(&owner, weekly_jakarta()).await.unwrap();

    let new_master = service
        .update(
            &owner,
            master.id,
            timed_following("2027-01-11T03:00:00.000Z", "2027-01-11T15:00:00"),
        )
        .await
        .unwrap();
    assert_ne!(new_master.id, master.id);
    assert_eq!(
        new_master.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z")
    );
    assert_eq!(
        stored_rrule(&service, &owner, master.id).await.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270104T030000Z")
    );
    assert_eq!(
        starts(&occurrences(&service, &owner, new_master.id).await),
        vec![
            "2027-01-11T08:00:00.000Z".to_owned(),
            "2027-01-18T08:00:00.000Z".to_owned(),
            "2027-01-25T08:00:00.000Z".to_owned(),
        ]
    );
    assert_eq!(
        starts(&occurrences(&service, &owner, master.id).await),
        vec!["2027-01-04T03:00:00.000Z".to_owned()]
    );

    db.finish().await;
}

#[tokio::test]
async fn row_k_a_following_split_at_the_last_monday_keeps_it() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service.create(&owner, weekly_jakarta()).await.unwrap();

    let new_master = service
        .update(
            &owner,
            master.id,
            timed_following("2027-01-25T03:00:00.000Z", "2027-01-25T15:00:00"),
        )
        .await
        .unwrap();
    assert_eq!(
        new_master.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z")
    );
    assert_eq!(
        starts(&occurrences(&service, &owner, new_master.id).await),
        vec!["2027-01-25T08:00:00.000Z".to_owned()]
    );
    assert_eq!(occurrences(&service, &owner, master.id).await.len(), 3);

    db.finish().await;
}

#[tokio::test]
async fn row_l_a_following_split_to_all_day_keeps_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service.create(&owner, weekly_jakarta()).await.unwrap();

    let new_master = service
        .update(
            &owner,
            master.id,
            to_all_day("following", Some("2027-01-11T03:00:00.000Z"), "2027-01-11"),
        )
        .await
        .unwrap();
    assert!(new_master.is_all_day);
    assert_eq!(
        new_master.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125")
    );
    let occs = occurrences(&service, &owner, new_master.id).await;
    assert_eq!(
        start_ons(&occs),
        vec![
            Some("2027-01-11".to_owned()),
            Some("2027-01-18".to_owned()),
            Some("2027-01-25".to_owned()),
        ]
    );
    assert_eq!(occurrences(&service, &owner, master.id).await.len(), 1);

    db.finish().await;
}

#[tokio::test]
async fn row_d_moving_a_timed_series_to_all_day_keeps_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service.create(&owner, weekly_jakarta()).await.unwrap();

    let updated = service
        .update(&owner, master.id, to_all_day("all", None, "2027-01-04"))
        .await
        .unwrap();
    assert!(updated.is_all_day);
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125")
    );
    let occs = occurrences(&service, &owner, master.id).await;
    assert_eq!(
        start_ons(&occs),
        vec![
            Some("2027-01-04".to_owned()),
            Some("2027-01-11".to_owned()),
            Some("2027-01-18".to_owned()),
            Some("2027-01-25".to_owned()),
        ]
    );

    db.finish().await;
}

#[tokio::test]
async fn row_e_moving_an_all_day_series_to_timed_keeps_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service
        .create(
            &owner,
            CreateEvent {
                title: "Weekly planning day".to_owned(),
                is_all_day: Some(true),
                start_on: Some("2027-01-04".to_owned()),
                end_on: Some("2027-01-04".to_owned()),
                rrule: Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let updated = service
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                is_all_day: Some(Some(false)),
                start_local: Some(Some("2027-01-04T10:00:00".to_owned())),
                time_zone: Some(Some("Asia/Jakarta".to_owned())),
                duration_minutes: Some(Some(60)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z")
    );
    let occs = occurrences(&service, &owner, master.id).await;
    assert_eq!(occs.len(), 4);
    assert_eq!(starts(&occs).last().unwrap(), "2027-01-25T03:00:00.000Z");

    db.finish().await;
}

#[tokio::test]
async fn row_f_until_before_the_old_time_ends_on_the_day_before() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service
        .create(
            &owner,
            CreateEvent {
                title: "Warehouse morning check".to_owned(),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T12:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=DAILY;UNTIL=20270125T030000Z".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let updated = service
        .update(&owner, master.id, timed_all("2027-01-04T09:00:00"))
        .await
        .unwrap();
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=DAILY;UNTIL=20270124T020000Z")
    );
    let occs = occurrences(&service, &owner, master.id).await;
    assert_eq!(occs.len(), 21);
    assert_eq!(starts(&occs).last().unwrap(), "2027-01-24T02:00:00.000Z");
    assert!(starts(&occs).iter().all(|s| !s.starts_with("2027-01-25")));

    db.finish().await;
}

#[tokio::test]
async fn row_g_moving_a_new_york_series_later_keeps_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service
        .create(
            &owner,
            CreateEvent {
                title: "Vendor pricing review".to_owned(),
                is_all_day: Some(false),
                start_local: Some("2027-01-04T21:00:00".to_owned()),
                time_zone: Some("America/New_York".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270126T020000Z".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let updated = service
        .update(&owner, master.id, timed_all("2027-01-04T22:00:00"))
        .await
        .unwrap();
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270126T030000Z")
    );
    let occs = occurrences(&service, &owner, master.id).await;
    assert_eq!(occs.len(), 4);
    assert_eq!(starts(&occs).last().unwrap(), "2027-01-26T03:00:00.000Z");

    db.finish().await;
}

#[tokio::test]
async fn a_room_series_moved_later_holds_the_room_on_the_last_monday() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let room_id = RoomService::new(db.pool.clone())
        .create(
            &owner,
            CreateRoom {
                name: "Cendana".to_owned(),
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
        .id;
    let mut create = weekly_jakarta();
    create.room_id = Some(room_id.to_string());
    let master = service.create(&owner, create).await.unwrap();

    let updated = service
        .update(&owner, master.id, timed_all("2027-01-04T15:00:00"))
        .await
        .unwrap();
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z")
    );
    assert_eq!(updated.room_id, Some(room_id));

    // Instance key, slot start and slot end per hold: the last Monday now holds 15:00 to
    // 16:00 in Jakarta, which is 08:00 to 09:00 UTC.
    type HoldRow = (String, String, String);
    let holds: Vec<HoldRow> = sqlx::query_as(
        "SELECT to_char(recurrence_instance_start AT TIME ZONE 'UTC', \
                        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(upper(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM room_bookings WHERE event_id = $1 ORDER BY recurrence_instance_start",
    )
    .bind(master.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(holds.len(), 4);
    assert_eq!(
        holds.last().unwrap(),
        &(
            "2027-01-25T08:00:00.000Z".to_owned(),
            "2027-01-25T08:00:00.000Z".to_owned(),
            "2027-01-25T09:00:00.000Z".to_owned(),
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn row_o_moving_zone_at_the_same_instant_keeps_the_last_monday_across_dst() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let service = EventService::new(db.pool.clone());
    let master = service
        .create(
            &owner,
            CreateEvent {
                title: "Cross-zone weekly".to_owned(),
                is_all_day: Some(false),
                start_local: Some("2027-03-01T09:00:00".to_owned()),
                time_zone: Some("America/New_York".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270329T130000Z".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let updated = service
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                start_local: Some(Some("2027-03-01T14:00:00".to_owned())),
                time_zone: Some(Some("UTC".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        updated.rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270329T140000Z")
    );

    let query = ListEventsQuery::parse(
        Some("2027-03-01T00:00:00.000Z"),
        Some("2027-04-01T00:00:00.000Z"),
        Some("200"),
        None,
    )
    .unwrap();
    let occs: Vec<CalendarEvent> = service
        .list(&owner, query)
        .await
        .unwrap()
        .data
        .into_iter()
        .filter(|e| e.id == master.id || e.series_id == Some(master.id))
        .collect();
    assert_eq!(occs.len(), 5);
    assert_eq!(starts(&occs).last().unwrap(), "2027-03-29T14:00:00.000Z");

    db.finish().await;
}
