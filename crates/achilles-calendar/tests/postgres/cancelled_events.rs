//! Cancelled events stay listed for their organizer and attendees (with who cancelled them)
//! until each person removes them, while free/busy, availability, rooms and reminders keep
//! ignoring them. Covers docs/calendar-meetings.md "Calendar" cancelled-event behaviour.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::reminders::{KIND_CALENDAR_REMINDER, register_job_handlers};
use achilles_calendar::{
    AvailabilityService, AvailabilityStatus, CalendarError, CalendarEvent, Caller, ContactsError,
    CreateEvent, CreateRoom, EventService, FreeBusyRequest, ListEventsQuery, Page,
    RoomAvailabilityRequest, RoomService, RoomTimelineQuery, SetRsvp, UpdateEvent,
};
use achilles_core::meetings::{
    AvailabilityError, BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner,
    LiveMeetingAvailability, ProvisionConferenceRequest,
};
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp};
use sqlx::PgPool;
use uuid::Uuid;

use super::occurrence_conference::{OCC, linked_series};
use super::pg::TestDb;
use super::setup_org_and_users;

/// Mondays at 10:00 UTC: instance keys of a weekly series from 2027-01-04.
const K: [&str; 4] = [
    "2027-01-04T10:00:00.000Z",
    "2027-01-11T10:00:00.000Z",
    "2027-01-18T10:00:00.000Z",
    "2027-01-25T10:00:00.000Z",
];

async fn member(pool: &PgPool, org_id: Uuid, name: &str) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(name)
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

fn attendee_ids(attendees: &[&Caller]) -> Vec<String> {
    attendees.iter().map(|c| c.user_id.to_string()).collect()
}

fn timed(title: &str, attendees: &[&Caller], start_local: &str) -> CreateEvent {
    CreateEvent {
        title: title.to_owned(),
        attendee_ids: Some(attendee_ids(attendees)),
        is_all_day: Some(false),
        start_local: Some(start_local.to_owned()),
        time_zone: Some("UTC".to_owned()),
        duration_minutes: Some(60),
        ..Default::default()
    }
}

fn weekly(title: &str, attendees: &[&Caller]) -> CreateEvent {
    CreateEvent {
        rrule: Some("FREQ=WEEKLY;COUNT=4".to_owned()),
        ..timed(title, attendees, "2027-01-04T10:00:00")
    }
}

fn target(scope: &str, instance: Option<&str>) -> EditTarget {
    EditTarget {
        edit_scope: Some(scope.to_owned()),
        instance_start: instance.map(str::to_owned),
    }
}

async fn list_window(
    svc: &EventService,
    caller: &Caller,
    include_cancelled: bool,
) -> Vec<CalendarEvent> {
    let raw = if include_cancelled { "true" } else { "false" };
    let query = ListEventsQuery::parse_with_include_cancelled(
        Some("2027-01-01T00:00:00.000Z"),
        Some("2027-03-01T00:00:00.000Z"),
        Some("50"),
        None,
        Some(raw),
    )
    .unwrap();
    svc.list(caller, query).await.unwrap().data
}

fn starts(items: &[CalendarEvent]) -> Vec<&str> {
    items.iter().map(|e| e.start_at.as_str()).collect()
}

#[tokio::test]
async fn cancelled_single_shows_cancelled_by_id_to_organizer_and_attendees_until_removed() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let bimo = member(&db.pool, org_id, "Bimo").await;
    let stranger = member(&db.pool, org_id, "Stranger").await;
    let svc = EventService::new(db.pool.clone());

    // The includeCancelled flag itself is validated like includeArchived on rooms.
    assert!(matches!(
        ListEventsQuery::parse_with_include_cancelled(
            Some("2027-01-01T00:00:00.000Z"),
            Some("2027-03-01T00:00:00.000Z"),
            None,
            None,
            Some("yes"),
        ),
        Err(ContactsError::Invalid(errors)) if errors.iter().any(|e| e.field == "includeCancelled")
    ));
    assert!(
        !ListEventsQuery::parse(
            Some("2027-01-01T00:00:00.000Z"),
            Some("2027-03-01T00:00:00.000Z"),
            None,
            None,
        )
        .unwrap()
        .include_cancelled
    );

    let ev = svc
        .create(
            &owner,
            timed("Planning", &[&alice, &bimo], "2027-01-05T10:00:00"),
        )
        .await
        .unwrap();
    // Bimo declined; a declined attendee still sees the cancelled event.
    sqlx::query(
        "UPDATE calendar_event_attendees SET rsvp = 'declined' \
         WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
    )
    .bind(org_id)
    .bind(ev.id)
    .bind(bimo.user_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // Removal on a live event conflicts for an attendee and hides nothing from a stranger.
    assert!(matches!(
        svc.remove_from_calendar(&alice, ev.id).await,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));
    assert!(matches!(
        svc.remove_from_calendar(&stranger, ev.id).await,
        Err(CalendarError::Contacts(ContactsError::NotFound))
    ));

    svc.cancel(&owner, ev.id).await.unwrap();

    let (cancelled_by_id,): (Option<Uuid>,) =
        sqlx::query_as("SELECT cancelled_by_id FROM calendar_events WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(ev.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(cancelled_by_id, Some(owner.user_id));

    // Default list never returns it; the inclusive list does, for organizer and attendees only.
    assert!(list_window(&svc, &owner, false).await.is_empty());
    assert!(list_window(&svc, &alice, false).await.is_empty());
    for viewer in [&owner, &alice, &bimo] {
        let items = list_window(&svc, viewer, true).await;
        assert_eq!(items.len(), 1, "viewer {}", viewer.user_id);
        assert!(items[0].cancelled_at.is_some());
        assert_eq!(items[0].cancelled_by_id, Some(owner.user_id));
        assert_eq!(items[0].cancelled_by_display_name.as_deref(), Some("owner"));
    }
    assert!(list_window(&svc, &stranger, true).await.is_empty());
    assert!(matches!(
        svc.remove_from_calendar(&stranger, ev.id).await,
        Err(CalendarError::Contacts(ContactsError::NotFound))
    ));

    // Removing hides it for that person only, and twice is still 204 at the service layer.
    svc.remove_from_calendar(&alice, ev.id).await.unwrap();
    svc.remove_from_calendar(&alice, ev.id).await.unwrap();
    assert!(list_window(&svc, &alice, true).await.is_empty());
    assert_eq!(list_window(&svc, &owner, true).await.len(), 1);
    assert_eq!(list_window(&svc, &bimo, true).await.len(), 1);
    let (removals,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM calendar_event_removals WHERE org_id = $1 AND user_id = $2",
    )
    .bind(org_id)
    .bind(alice.user_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(removals, 1);

    db.finish().await;
}

#[tokio::test]
async fn cancelled_series_expands_with_moved_exception_cancelled_at_its_time() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let bimo = member(&db.pool, org_id, "Bimo").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly("Standup", &[&alice, &bimo]))
        .await
        .unwrap();
    let moved = UpdateEvent {
        edit_scope: Some("this".to_owned()),
        instance_start: Some(K[2].to_owned()),
        start_local: Some(Some("2027-01-18T14:00:00".to_owned())),
        ..Default::default()
    };
    let exception = svc.update(&owner, master.id, moved).await.unwrap();
    assert_eq!(exception.start_at, "2027-01-18T14:00:00.000Z");

    svc.cancel_scoped(&owner, master.id, target("all", None))
        .await
        .unwrap();

    assert!(list_window(&svc, &owner, false).await.is_empty());
    for viewer in [&owner, &alice] {
        let items = list_window(&svc, viewer, true).await;
        assert_eq!(items.len(), 4, "viewer {}", viewer.user_id);
        let got = starts(&items);
        for want in [K[0], K[1], "2027-01-18T14:00:00.000Z", K[3]] {
            assert!(got.contains(&want), "missing {want} in {got:?}");
        }
        for item in &items {
            assert!(item.cancelled_at.is_some());
            assert_eq!(item.cancelled_by_id, Some(owner.user_id));
            assert_eq!(item.cancelled_by_display_name.as_deref(), Some("owner"));
        }
        let ex_item = items.iter().find(|e| e.id == exception.id).unwrap();
        assert_eq!(ex_item.series_id, Some(master.id));
        assert_eq!(ex_item.recurrence_instance_start.as_deref(), Some(K[2]));
    }

    // Alice removes via an expanded occurrence (the master id): the whole series hides for her.
    svc.remove_from_calendar(&alice, master.id).await.unwrap();
    assert!(list_window(&svc, &alice, true).await.is_empty());
    assert_eq!(list_window(&svc, &owner, true).await.len(), 4);

    // Bimo removes via the exception id: the removal is stored on the master, hiding every slot.
    svc.remove_from_calendar(&bimo, exception.id).await.unwrap();
    assert!(list_window(&svc, &bimo, true).await.is_empty());
    assert_eq!(list_window(&svc, &owner, true).await.len(), 4);
    let (stored_on,): (Uuid,) = sqlx::query_as(
        "SELECT event_id FROM calendar_event_removals \
         WHERE org_id = $1 AND user_id = $2",
    )
    .bind(org_id)
    .bind(bimo.user_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(stored_on, master.id);

    db.finish().await;
}

#[tokio::test]
async fn cancelled_occurrence_tombstone_shows_to_attendee_and_removal_hides_only_that_slot() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly("Standup", &[&alice]))
        .await
        .unwrap();
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[1])))
        .await
        .unwrap();

    // The tombstone carries the master's attendees (organizer included, same RSVP).
    let (tombstone_id, tombstone_attendees): (Uuid, i64) = sqlx::query_as(
        "SELECT t.id, (SELECT count(*) FROM calendar_event_attendees a \
          WHERE a.event_id = t.id) \
         FROM calendar_events t \
         WHERE t.org_id = $1 AND t.series_id = $2 AND t.cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tombstone_attendees, 2);

    // An attendee who is not the organizer sees the one cancelled occurrence.
    for viewer in [&owner, &alice] {
        let items = list_window(&svc, viewer, true).await;
        assert_eq!(items.len(), 4, "viewer {}", viewer.user_id);
        let tomb = items.iter().find(|e| e.id == tombstone_id).unwrap();
        assert_eq!(tomb.start_at, K[1]);
        assert_eq!(tomb.series_id, Some(master.id));
        assert_eq!(tomb.cancelled_by_id, Some(owner.user_id));
        assert!(tomb.attendees.iter().any(|a| a.user_id == alice.user_id));
        assert!(tomb.attendees.iter().any(|a| a.user_id == owner.user_id));
        let live = list_window(&svc, viewer, false).await;
        assert_eq!(live.len(), 3);
        assert!(!starts(&live).contains(&K[1]));
    }

    // Removing the tombstone hides only that slot for Alice.
    svc.remove_from_calendar(&alice, tombstone_id)
        .await
        .unwrap();
    let alice_items = list_window(&svc, &alice, true).await;
    assert_eq!(alice_items.len(), 3);
    assert!(!starts(&alice_items).contains(&K[1]));
    assert!(starts(&alice_items).contains(&K[0]));
    assert_eq!(list_window(&svc, &owner, true).await.len(), 4);

    db.finish().await;
}

#[tokio::test]
async fn cancelling_a_moved_exception_directly_records_cancelled_by_id_on_that_row() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly("Standup", &[&alice]))
        .await
        .unwrap();
    let exception = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[1].to_owned()),
                start_local: Some(Some("2027-01-11T15:00:00".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    svc.cancel(&owner, exception.id).await.unwrap();

    let (cancelled_by_id,): (Option<Uuid>,) =
        sqlx::query_as("SELECT cancelled_by_id FROM calendar_events WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(exception.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(cancelled_by_id, Some(owner.user_id));

    let items = list_window(&svc, &alice, true).await;
    assert_eq!(items.len(), 4);
    let cancelled = items.iter().find(|e| e.id == exception.id).unwrap();
    assert_eq!(cancelled.start_at, "2027-01-11T15:00:00.000Z");
    assert_eq!(cancelled.cancelled_by_id, Some(owner.user_id));
    let live_master = items.iter().find(|e| e.id == master.id).unwrap();
    assert!(live_master.cancelled_at.is_none());
    assert_eq!(live_master.cancelled_by_id, None);

    db.finish().await;
}

#[tokio::test]
async fn team_member_who_is_neither_organizer_nor_attendee_misses_the_cancelled_team_event() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let teammate = member(&db.pool, org_id, "Teammate").await;
    let svc = EventService::new(db.pool.clone());

    let team_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO teams (id, org_id, handle, name, lead_id) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(team_id)
    .bind(org_id)
    .bind(format!("t{}", &team_id.simple().to_string()[20..]))
    .bind("Platform")
    .bind(owner.user_id)
    .execute(&db.pool)
    .await
    .unwrap();
    for m in [&owner, &teammate] {
        sqlx::query(
            "INSERT INTO team_members (id, org_id, team_id, user_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(team_id)
        .bind(m.user_id)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let mut input = timed("Team review", &[&alice], "2027-01-05T10:00:00");
    input.layer = Some("team".to_owned());
    input.team_id = Some(team_id.to_string());
    input.visibility = Some("default".to_owned());
    let ev = svc.create(&owner, input).await.unwrap();

    // The teammate sees the live team event through the team branch.
    assert_eq!(list_window(&svc, &teammate, false).await.len(), 1);

    svc.cancel(&owner, ev.id).await.unwrap();

    assert!(list_window(&svc, &teammate, true).await.is_empty());
    assert_eq!(list_window(&svc, &alice, true).await.len(), 1);
    assert_eq!(list_window(&svc, &owner, true).await.len(), 1);
    // The single-event read keeps its wider access rule.
    assert!(svc.get(&teammate, ev.id).await.is_ok());

    db.finish().await;
}

#[tokio::test]
async fn tombstone_whose_slot_the_master_no_longer_has_is_not_listed() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    let master = svc.create(&owner, weekly("Standup", &[])).await.unwrap();
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[1])))
        .await
        .unwrap();
    // Move the tombstone's key off the series grid, as a rule edit that drops the
    // slot would leave it behind.
    sqlx::query(
        "UPDATE calendar_events \
         SET recurrence_instance_start = $2::timestamptz + interval '30 minutes' \
         WHERE org_id = $1 AND series_id = $3 AND cancelled_at IS NOT NULL \
           AND recurrence_instance_start = $2::timestamptz",
    )
    .bind(org_id)
    .bind(K[1])
    .bind(master.id)
    .execute(&db.pool)
    .await
    .unwrap();

    let items = list_window(&svc, &owner, true).await;
    assert!(
        items
            .iter()
            .all(|e| e.series_id != Some(master.id) || e.cancelled_at.is_none()),
        "stale tombstone listed: {items:?}"
    );
    assert!(items.iter().all(|e| e.cancelled_at.is_none()));

    db.finish().await;
}

#[tokio::test]
async fn patch_and_rsvp_on_cancelled_events_still_conflict() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let svc = EventService::new(db.pool.clone());

    let single = svc
        .create(&owner, timed("Planning", &[&alice], "2027-01-05T10:00:00"))
        .await
        .unwrap();
    svc.cancel(&owner, single.id).await.unwrap();
    assert!(matches!(
        svc.update(
            &owner,
            single.id,
            UpdateEvent {
                title: Some(Some("New title".to_owned())),
                ..Default::default()
            },
        )
        .await,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));
    assert!(matches!(
        svc.rsvp(
            &alice,
            single.id,
            SetRsvp {
                rsvp: "accepted".to_owned(),
                instance_start: None,
            },
        )
        .await,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));

    let master = svc
        .create(&owner, weekly("Standup", &[&alice]))
        .await
        .unwrap();
    svc.cancel_scoped(&owner, master.id, target("all", None))
        .await
        .unwrap();
    assert!(matches!(
        svc.rsvp(
            &alice,
            master.id,
            SetRsvp {
                rsvp: "accepted".to_owned(),
                instance_start: Some(K[0].to_owned()),
            },
        )
        .await,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));

    db.finish().await;
}

struct NoLiveMeeting;

impl LiveMeetingAvailability for NoLiveMeeting {
    fn users_in_meeting<'a>(
        &'a self,
        _org_id: Uuid,
        _user_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, AvailabilityError>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

fn utc_wall_clock_at(ts: Timestamp) -> String {
    let dt = ts.to_zoned(TimeZone::UTC).datetime();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second()
    )
}

fn now_utc_plus_minutes(mins: i64) -> Timestamp {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let rounded = (now_secs / 60) * 60;
    Timestamp::from_second(rounded).unwrap() + SignedDuration::from_mins(mins)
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

async fn busy_starts(
    svc: &EventService,
    caller: &Caller,
    user_id: Uuid,
    from_at: &str,
    to_at: &str,
) -> Vec<String> {
    let entries = svc
        .free_busy(
            caller,
            FreeBusyRequest {
                user_ids: vec![user_id.to_string()],
                from_at: from_at.to_owned(),
                to_at: to_at.to_owned(),
            },
        )
        .await
        .unwrap();
    entries[0].busy.iter().map(|b| b.start_at.clone()).collect()
}

#[tokio::test]
async fn free_busy_ignores_cancelled_single_series_and_occurrence() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let window = ("2027-01-01T00:00:00.000Z", "2027-03-01T00:00:00.000Z");

    let single = svc
        .create(&owner, timed("One-off", &[], "2027-01-05T10:00:00"))
        .await
        .unwrap();
    assert_eq!(
        busy_starts(&svc, &owner, owner.user_id, window.0, window.1).await,
        vec!["2027-01-05T10:00:00.000Z"]
    );
    svc.cancel(&owner, single.id).await.unwrap();
    assert!(
        busy_starts(&svc, &owner, owner.user_id, window.0, window.1)
            .await
            .is_empty()
    );

    let master = svc.create(&owner, weekly("Standup", &[])).await.unwrap();
    assert_eq!(
        busy_starts(&svc, &owner, owner.user_id, window.0, window.1)
            .await
            .len(),
        4
    );
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[1])))
        .await
        .unwrap();
    let after_one = busy_starts(&svc, &owner, owner.user_id, window.0, window.1).await;
    assert_eq!(after_one.len(), 3);
    assert!(!after_one.iter().any(|s| s == K[1]));
    svc.cancel_scoped(&owner, master.id, target("all", None))
        .await
        .unwrap();
    assert!(
        busy_starts(&svc, &owner, owner.user_id, window.0, window.1)
            .await
            .is_empty()
    );

    db.finish().await;
}

#[tokio::test]
async fn availability_ignores_cancelled_single_series_and_occurrence() {
    let db = TestDb::new().await;
    let (org_id, _owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let availability = AvailabilityService::new(db.pool.clone(), Arc::new(NoLiveMeeting));
    let start = now_utc_plus_minutes(-30);
    let start_local = utc_wall_clock_at(start);

    // One organizer per case, so each status read is only about that case's event.
    let single_owner = member(&db.pool, org_id, "SingleOwner").await;
    let single = svc
        .create(
            &single_owner,
            CreateEvent {
                duration_minutes: Some(120),
                ..timed("Now single", &[], &start_local)
            },
        )
        .await
        .unwrap();
    assert_eq!(
        availability
            .status(&single_owner, single_owner.user_id)
            .await
            .unwrap(),
        AvailabilityStatus::Busy
    );
    svc.cancel(&single_owner, single.id).await.unwrap();
    assert_eq!(
        availability
            .status(&single_owner, single_owner.user_id)
            .await
            .unwrap(),
        AvailabilityStatus::Available
    );

    let series_owner = member(&db.pool, org_id, "SeriesOwner").await;
    let master = svc
        .create(
            &series_owner,
            CreateEvent {
                duration_minutes: Some(120),
                rrule: Some("FREQ=DAILY;COUNT=3".to_owned()),
                ..timed("Now series", &[], &start_local)
            },
        )
        .await
        .unwrap();
    assert_eq!(
        availability
            .status(&series_owner, series_owner.user_id)
            .await
            .unwrap(),
        AvailabilityStatus::Busy
    );
    svc.cancel_scoped(&series_owner, master.id, target("all", None))
        .await
        .unwrap();
    assert_eq!(
        availability
            .status(&series_owner, series_owner.user_id)
            .await
            .unwrap(),
        AvailabilityStatus::Available
    );

    let occ_owner = member(&db.pool, org_id, "OccOwner").await;
    let occ_master = svc
        .create(
            &occ_owner,
            CreateEvent {
                duration_minutes: Some(120),
                rrule: Some("FREQ=DAILY;COUNT=3".to_owned()),
                ..timed("Now occurrence", &[], &start_local)
            },
        )
        .await
        .unwrap();
    assert_eq!(
        availability
            .status(&occ_owner, occ_owner.user_id)
            .await
            .unwrap(),
        AvailabilityStatus::Busy
    );
    svc.cancel_scoped(
        &occ_owner,
        occ_master.id,
        target("this", Some(&occ_master.start_at.clone())),
    )
    .await
    .unwrap();
    assert_eq!(
        availability
            .status(&occ_owner, occ_owner.user_id)
            .await
            .unwrap(),
        AvailabilityStatus::Available
    );

    db.finish().await;
}

async fn room_is_free(
    svc: &EventService,
    caller: &Caller,
    room_id: Uuid,
    start_local: &str,
) -> bool {
    svc.room_availability(
        caller,
        RoomAvailabilityRequest {
            room_id: room_id.to_string(),
            start_local: start_local.to_owned(),
            time_zone: "UTC".to_owned(),
            duration_minutes: 60,
            exclude_event_id: None,
            rrule: None,
            edit_scope: None,
            instance_start: None,
        },
    )
    .await
    .unwrap()
    .is_available
}

#[tokio::test]
async fn rooms_ignore_cancelled_single_series_and_occurrence() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let room_a = room(&db.pool, &owner, "Borobudur").await;

    let mut single_input = timed("Room single", &[], "2027-01-05T10:00:00");
    single_input.room_id = Some(room_a.to_string());
    let single = svc.create(&owner, single_input).await.unwrap();
    assert!(!room_is_free(&svc, &owner, room_a, "2027-01-05T10:00:00").await);
    svc.cancel(&owner, single.id).await.unwrap();
    assert!(room_is_free(&svc, &owner, room_a, "2027-01-05T10:00:00").await);

    let mut series_input = weekly("Room series", &[]);
    series_input.room_id = Some(room_a.to_string());
    let master = svc.create(&owner, series_input).await.unwrap();
    assert!(!room_is_free(&svc, &owner, room_a, "2027-01-11T10:00:00").await);
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[1])))
        .await
        .unwrap();
    assert!(room_is_free(&svc, &owner, room_a, "2027-01-11T10:00:00").await);
    assert!(!room_is_free(&svc, &owner, room_a, "2027-01-04T10:00:00").await);
    svc.cancel_scoped(&owner, master.id, target("all", None))
        .await
        .unwrap();
    assert!(room_is_free(&svc, &owner, room_a, "2027-01-04T10:00:00").await);

    // No booking row survives on the timeline for any cancelled slot.
    let room_a_raw = room_a.to_string();
    let timeline = svc
        .room_timeline(
            &owner,
            RoomTimelineQuery::parse(
                Some("2027-01-01T00:00:00.000Z"),
                Some("2027-03-01T00:00:00.000Z"),
                Some(room_a_raw.as_str()),
                None,
                None,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert!(timeline.data.is_empty());

    db.finish().await;
}

fn reminder_registry() -> JobRegistry {
    register_job_handlers(JobRegistry::new()).unwrap()
}

async fn job_statuses(pool: &PgPool, event_id: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT status FROM scheduled_jobs \
         WHERE kind = $1 AND dedupe_key = $2 \
         ORDER BY created_at ASC, id ASC",
    )
    .bind(KIND_CALENDAR_REMINDER)
    .bind(event_id.to_string())
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn outbox_targets(pool: &PgPool, aggregate_id: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT target_user_id FROM outbox_events \
         WHERE event_type = 'calendar.reminder_due' AND aggregate_id = $1 \
         ORDER BY target_user_id ASC",
    )
    .bind(aggregate_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn reminders_fire_nothing_for_cancelled_single_series_or_occurrence() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let reg = reminder_registry();
    let start = now_utc_plus_minutes(30);
    let start_local = utc_wall_clock_at(start);

    let mut single_input = timed("Reminder single", &[], &start_local);
    single_input.reminder_minutes = Some(10);
    let single = svc.create(&owner, single_input).await.unwrap();
    svc.cancel(&owner, single.id).await.unwrap();
    assert_eq!(job_statuses(&db.pool, single.id).await, vec!["cancelled"]);

    let mut series_input = CreateEvent {
        rrule: Some("FREQ=DAILY;COUNT=3".to_owned()),
        reminder_minutes: Some(10),
        ..timed("Reminder series", &[], &start_local)
    };
    let master = svc.create(&owner, series_input.clone()).await.unwrap();
    svc.cancel_scoped(&owner, master.id, target("all", None))
        .await
        .unwrap();
    assert_eq!(job_statuses(&db.pool, master.id).await, vec!["cancelled"]);

    series_input.title = "Reminder occurrence".to_owned();
    let occ_master = svc.create(&owner, series_input).await.unwrap();
    svc.cancel_scoped(
        &owner,
        occ_master.id,
        target("this", Some(&occ_master.start_at.clone())),
    )
    .await
    .unwrap();

    // Past the first (cancelled) occurrence's reminder time: nothing fires for any case.
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        21 * 60,
        100,
    )
    .await
    .unwrap();
    assert!(outbox_targets(&db.pool, single.id).await.is_empty());
    assert!(outbox_targets(&db.pool, master.id).await.is_empty());
    assert!(outbox_targets(&db.pool, occ_master.id).await.is_empty());

    // The next live occurrence of the third series still fires for the organizer only.
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        24 * 3600 + 21 * 60,
        100,
    )
    .await
    .unwrap();
    assert_eq!(
        outbox_targets(&db.pool, occ_master.id).await,
        vec![owner.user_id]
    );
    assert!(outbox_targets(&db.pool, single.id).await.is_empty());
    assert!(outbox_targets(&db.pool, master.id).await.is_empty());

    db.finish().await;
}

#[derive(Clone, Debug)]
enum ProvisionCall {
    Provision(
        #[allow(dead_code, reason = "recorded for call inspection")] ProvisionConferenceRequest,
    ),
    Cancel {
        #[allow(dead_code, reason = "recorded for call inspection")]
        meeting_id: Uuid,
    },
    EventCancelled {
        meeting_id: Uuid,
    },
}

struct FakeProvisioner {
    calls: Mutex<Vec<ProvisionCall>>,
    meetings: Mutex<HashMap<Uuid, Uuid>>,
}

impl ConferenceProvisioner for FakeProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            let meeting_id = *self
                .meetings
                .lock()
                .unwrap()
                .entry(request.calendar_event_id)
                .or_insert_with(Uuid::now_v7);
            self.calls
                .lock()
                .unwrap()
                .push(ProvisionCall::Provision(request));
            Ok(ConferenceLink {
                meeting_id,
                join_url: format!("http://web.allowed.test/meetings/{meeting_id}"),
            })
        })
    }

    fn cancel<'a>(
        &'a self,
        _org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(ProvisionCall::Cancel { meeting_id });
            Ok(())
        })
    }

    fn event_cancelled<'a>(
        &'a self,
        _org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(ProvisionCall::EventCancelled { meeting_id });
            Ok(())
        })
    }
}

#[tokio::test]
async fn cancelling_a_single_and_a_series_calls_event_cancelled_on_their_meeting() {
    // A whole-event cancel reaches the meeting through event_cancelled: an idle
    // meeting ends at once, a live one finishes and then ends for good.
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let fake = Arc::new(FakeProvisioner {
        calls: Mutex::new(Vec::new()),
        meetings: Mutex::new(HashMap::new()),
    });
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    let single = svc
        .create(&owner, timed("Meeting single", &[], "2027-01-05T10:00:00"))
        .await
        .unwrap();
    let linked = svc.add_conference(&owner, single.id).await.unwrap();
    let meeting_id = linked
        .conference
        .as_ref()
        .and_then(|c| c.get("meetingId"))
        .and_then(|v| v.as_str())
        .map(|s| Uuid::parse_str(s).unwrap())
        .unwrap();
    fake.calls.lock().unwrap().clear();
    svc.cancel(&owner, single.id).await.unwrap();
    assert!(matches!(
        &fake.calls.lock().unwrap()[..],
        [ProvisionCall::EventCancelled { meeting_id: m }] if *m == meeting_id
    ));

    let master = svc
        .create(&owner, weekly("Meeting series", &[]))
        .await
        .unwrap();
    let linked = svc.add_conference(&owner, master.id).await.unwrap();
    let meeting_id = linked
        .conference
        .as_ref()
        .and_then(|c| c.get("meetingId"))
        .and_then(|v| v.as_str())
        .map(|s| Uuid::parse_str(s).unwrap())
        .unwrap();
    fake.calls.lock().unwrap().clear();
    svc.cancel_scoped(&owner, master.id, target("all", None))
        .await
        .unwrap();
    assert!(matches!(
        &fake.calls.lock().unwrap()[..],
        [ProvisionCall::EventCancelled { meeting_id: m }] if *m == meeting_id
    ));

    // Cutting "this and following" at the first occurrence is the whole series for the
    // meeting too: the same event_cancelled call, not cancel.
    let (cut_master, _conf, cut_meeting) = linked_series(&svc, &owner, vec![]).await;
    fake.calls.lock().unwrap().clear();
    svc.cancel_scoped(&owner, cut_master.id, target("following", Some(&OCC[0])))
        .await
        .unwrap();
    assert!(matches!(
        &fake.calls.lock().unwrap()[..],
        [ProvisionCall::EventCancelled { meeting_id: m }] if *m == cut_meeting
    ));

    db.finish().await;
}

#[tokio::test]
async fn remove_from_calendar_racing_a_tombstone_delete_returns_not_found() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly("Standup", &[&alice]))
        .await
        .unwrap();
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[1])))
        .await
        .unwrap();
    let (tombstone_id,): (Uuid,) = sqlx::query_as(
        "SELECT id FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();

    // One transaction deletes the tombstone and holds the delete open; removing it from
    // Alice's calendar runs at the same time. The delete commits, so the removal must
    // answer 404, not fail on the removal foreign key.
    let mut deleter = db.pool.begin().await.unwrap();
    sqlx::query("DELETE FROM calendar_events WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(tombstone_id)
        .execute(&mut *deleter)
        .await
        .unwrap();

    let remover = {
        let svc = svc.clone();
        let alice = alice.clone();
        tokio::spawn(async move { svc.remove_from_calendar(&alice, tombstone_id).await })
    };
    // Commit only once the remover waits on the row lock; a fixed sleep could let it read before
    // the delete is held and pass without exercising the lock.
    let mut blocked = false;
    for _ in 0..200 {
        let (waiting,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(&db.pool)
        .await
        .unwrap();
        if waiting > 0 {
            blocked = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        blocked,
        "the removal never waited on the deleted row's lock"
    );
    deleter.commit().await.unwrap();

    let result = tokio::time::timeout(std::time::Duration::from_secs(10), remover)
        .await
        .expect("removal finished")
        .unwrap();
    assert!(
        matches!(
            result,
            Err(CalendarError::Contacts(ContactsError::NotFound))
        ),
        "expected NotFound, got {result:?}"
    );

    db.finish().await;
}

/// Lists one page of the cancelled-inclusive window `[from, to)`.
async fn list_page(
    svc: &EventService,
    caller: &Caller,
    window: (&str, &str),
    limit: &str,
    cursor: Option<&str>,
) -> Page<CalendarEvent> {
    let query = ListEventsQuery::parse_with_include_cancelled(
        Some(window.0),
        Some(window.1),
        Some(limit),
        cursor,
        Some("true"),
    )
    .unwrap();
    svc.list(caller, query).await.unwrap()
}

#[tokio::test]
async fn paging_past_a_stale_tombstone_returns_every_row_exactly_once() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    // A weekly series from 2027-01-04 whose 2027-01-11 occurrence is cancelled: a tombstone.
    let master = svc.create(&owner, weekly("Standup", &[])).await.unwrap();
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[1])))
        .await
        .unwrap();
    // Every second day from 2027-01-04 never lands on 2027-01-11, so the tombstone is stale:
    // it is not listed, but it still takes a row in the singles query.
    sqlx::query(
        "UPDATE calendar_events SET rrule = 'FREQ=DAILY;INTERVAL=2', updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(master.id)
    .execute(&db.pool)
    .await
    .unwrap();
    for (title, start) in [
        ("Budget review", "2027-01-11T12:00:00"),
        ("Vendor call", "2027-01-11T13:00:00"),
        ("Hiring sync", "2027-01-11T14:00:00"),
    ] {
        svc.create(&owner, timed(title, &[], start)).await.unwrap();
    }
    // The window ends before the rule's next occurrence (2027-01-12), so the series runs out
    // inside the walk and the singles alone decide where the last page ends.
    let window = ("2027-01-01T00:00:00.000Z", "2027-01-12T00:00:00.000Z");

    let full = list_page(&svc, &owner, window, "200", None).await;
    assert!(
        full.data.iter().all(|ev| ev.start_at != K[1]),
        "the stale tombstone must not be listed"
    );
    let expected: Vec<(String, String)> = full
        .data
        .iter()
        .map(|ev| (ev.title.clone(), ev.start_at.clone()))
        .collect();

    // Walking every page of two must reproduce the unpaged list exactly, in order.
    let mut walked: Vec<(String, String)> = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..50 {
        let page = list_page(&svc, &owner, window, "2", cursor.as_deref()).await;
        walked.extend(
            page.data
                .iter()
                .map(|ev| (ev.title.clone(), ev.start_at.clone())),
        );
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    assert_eq!(
        walked
            .iter()
            .filter(|(title, _)| title == "Hiring sync")
            .count(),
        1,
        "Hiring sync must survive the walk"
    );
    assert_eq!(walked, expected, "the walk must return every row once");

    db.finish().await;
}

/// The tombstone (cancelled occurrence) row of a series master.
async fn tombstone_of(pool: &PgPool, org_id: Uuid, master_id: Uuid) -> Uuid {
    let (id,): (Uuid,) = sqlx::query_as(
        "SELECT id FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master_id)
    .fetch_one(pool)
    .await
    .unwrap();
    id
}

/// The user ids with an attendee row on an event, sorted.
async fn attendee_user_ids(pool: &PgPool, event_id: Uuid) -> Vec<Uuid> {
    let mut ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM calendar_event_attendees WHERE event_id = $1")
            .bind(event_id)
            .fetch_all(pool)
            .await
            .unwrap();
    ids.sort();
    ids
}

#[tokio::test]
async fn editing_series_attendees_moves_a_cancelled_occurrence_with_them() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let jordan = member(&db.pool, org_id, "Jordan").await;
    let priya = member(&db.pool, org_id, "Priya").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly("Weekly design sync", &[&alice, &jordan]))
        .await
        .unwrap();
    // Alice declines the series; her row on the cancelled occurrence must keep that answer.
    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "declined".to_owned(),
            instance_start: None,
        },
    )
    .await
    .unwrap();
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[1])))
        .await
        .unwrap();
    let tombstone_id = tombstone_of(&db.pool, org_id, master.id).await;

    // Jordan leaves the series and Priya joins it.
    svc.update(
        &owner,
        master.id,
        UpdateEvent {
            attendee_ids: Some(Some(attendee_ids(&[&alice, &priya]))),
            edit_scope: Some("all".to_owned()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Jordan no longer sees the cancelled occurrence, neither in the list nor by id.
    let jordan_items = list_window(&svc, &jordan, true).await;
    assert!(
        jordan_items.iter().all(|e| e.id != tombstone_id),
        "a removed attendee still lists the cancelled occurrence"
    );
    assert!(matches!(
        svc.get(&jordan, tombstone_id).await,
        Err(CalendarError::Contacts(ContactsError::NotFound))
    ));

    // Priya sees it, with the organizer, Alice and herself as attendees.
    let priya_items = list_window(&svc, &priya, true).await;
    let tomb = priya_items
        .iter()
        .find(|e| e.id == tombstone_id)
        .expect("an added attendee lists the cancelled occurrence");
    assert_eq!(tomb.start_at, K[1]);
    assert_eq!(tomb.cancelled_by_id, Some(owner.user_id));
    assert!(svc.get(&priya, tombstone_id).await.is_ok());
    let mut expected = vec![owner.user_id, alice.user_id, priya.user_id];
    expected.sort();
    assert_eq!(attendee_user_ids(&db.pool, tombstone_id).await, expected);

    // Alice's kept row keeps her declined answer; Priya's new row starts at needs_action.
    let (alice_rsvp, priya_rsvp): (String, String) = sqlx::query_as(
        "SELECT \
           (SELECT rsvp FROM calendar_event_attendees WHERE event_id = $1 AND user_id = $2), \
           (SELECT rsvp FROM calendar_event_attendees WHERE event_id = $1 AND user_id = $3)",
    )
    .bind(tombstone_id)
    .bind(alice.user_id)
    .bind(priya.user_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(alice_rsvp, "declined");
    assert_eq!(priya_rsvp, "needs_action");

    db.finish().await;
}

#[tokio::test]
async fn following_split_gives_the_moved_cancelled_occurrence_the_new_series_attendees() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let jordan = member(&db.pool, org_id, "Jordan").await;
    let priya = member(&db.pool, org_id, "Priya").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly("Weekly design sync", &[&alice, &jordan]))
        .await
        .unwrap();
    svc.cancel_scoped(&owner, master.id, target("this", Some(K[2])))
        .await
        .unwrap();
    let tombstone_id = tombstone_of(&db.pool, org_id, master.id).await;

    // Following from the second occurrence moves the cancelled third one to the new series, and
    // the new series takes the edited attendees: Jordan leaves, Priya joins.
    let new_series = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                attendee_ids: Some(Some(attendee_ids(&[&alice, &priya]))),
                edit_scope: Some("following".to_owned()),
                instance_start: Some(K[1].to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_ne!(new_series.id, master.id, "the split creates a new series");
    let (series_of_tombstone,): (Option<Uuid>,) =
        sqlx::query_as("SELECT series_id FROM calendar_events WHERE id = $1")
            .bind(tombstone_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(series_of_tombstone, Some(new_series.id));

    let jordan_items = list_window(&svc, &jordan, true).await;
    assert!(
        jordan_items.iter().all(|e| e.id != tombstone_id),
        "a removed attendee still lists the moved cancelled occurrence"
    );
    let priya_items = list_window(&svc, &priya, true).await;
    let tomb = priya_items
        .iter()
        .find(|e| e.id == tombstone_id)
        .expect("an added attendee lists the moved cancelled occurrence");
    assert_eq!(tomb.start_at, K[2]);
    let mut expected = vec![owner.user_id, alice.user_id, priya.user_id];
    expected.sort();
    assert_eq!(attendee_user_ids(&db.pool, tombstone_id).await, expected);

    db.finish().await;
}

#[tokio::test]
async fn remove_from_calendar_from_another_org_is_not_found_and_writes_no_removal() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let svc = EventService::new(db.pool.clone());

    let ev = svc
        .create(&owner, timed("Planning", &[&alice], "2027-01-05T10:00:00"))
        .await
        .unwrap();
    svc.cancel(&owner, ev.id).await.unwrap();

    // A member of another organization names the cancelled event's id. The event does not exist
    // in their organization, so the removal answers not-found and writes nothing.
    let other_org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(other_org)
        .bind("Other Org")
        .execute(&db.pool)
        .await
        .unwrap();
    let outsider = member(&db.pool, other_org, "Outsider").await;

    assert!(matches!(
        svc.remove_from_calendar(&outsider, ev.id).await,
        Err(CalendarError::Contacts(ContactsError::NotFound))
    ));
    let (removals,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM calendar_event_removals WHERE event_id = $1")
            .bind(ev.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        removals, 0,
        "a cross-org removal must not write a removal row"
    );

    // The event stays cancelled and listed for its own attendee.
    assert!(svc.get(&alice, ev.id).await.unwrap().cancelled_at.is_some());

    db.finish().await;
}
