use achilles_auth::OrgRole;
use achilles_calendar::reminders::{KIND_CALENDAR_REMINDER, register_job_handlers};
use achilles_calendar::{Caller, CreateEvent, EditTarget, EventService, UpdateEvent};
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp};
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

fn reminder_registry() -> JobRegistry {
    register_job_handlers(JobRegistry::new()).unwrap()
}

async fn add_member(pool: &PgPool, org_id: Uuid, name: &str) -> Uuid {
    let uid = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(uid)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(uid)
    .execute(pool)
    .await
    .unwrap();
    uid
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
async fn reminder_fires_once_at_set_time_moves_on_edit_and_cancels() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let reg = reminder_registry();

    let start_a = now_utc_plus_minutes(30);
    let moved = svc
        .create(
            &owner,
            CreateEvent {
                title: "Design critique".to_owned(),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start_a)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                reminder_minutes: Some(10),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // 1 second before run_at (19m59s from now -> 18m is well before run_at at ~20m).
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        18 * 60,
        100,
    )
    .await
    .unwrap();
    assert!(outbox_targets(&db.pool, moved.id).await.is_empty());

    // Move event 60 minutes later; old reminder time (21m) must no longer fire.
    let start_b = now_utc_plus_minutes(90);
    svc.update(
        &owner,
        moved.id,
        UpdateEvent {
            start_local: Some(Some(utc_wall_clock_at(start_b))),
            ..Default::default()
        },
    )
    .await
    .unwrap();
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
    assert!(outbox_targets(&db.pool, moved.id).await.is_empty());

    // Cancelled event: job status becomes cancelled and produces no outbox row.
    let cancelled = svc
        .create(
            &owner,
            CreateEvent {
                title: "Cancelled sync".to_owned(),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start_a)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                reminder_minutes: Some(10),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    svc.cancel(&owner, cancelled.id).await.unwrap();
    assert_eq!(
        job_statuses(&db.pool, cancelled.id).await,
        vec!["cancelled"]
    );

    // Advance past moved event's reminder (81m). Only `moved` fires, once.
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        81 * 60,
        100,
    )
    .await
    .unwrap();
    assert_eq!(
        outbox_targets(&db.pool, moved.id).await,
        vec![owner.user_id]
    );
    assert!(outbox_targets(&db.pool, cancelled.id).await.is_empty());
    assert_eq!(job_statuses(&db.pool, moved.id).await, vec!["completed"]);

    db.finish().await;
}

#[tokio::test]
async fn two_concurrent_sweepers_deliver_once_and_schedule_next_occurrence() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let member_id = add_member(&db.pool, org_id, "member").await;
    let svc = EventService::new(db.pool.clone());
    let reg = reminder_registry();

    let start = now_utc_plus_minutes(30);
    let master = svc
        .create(
            &owner,
            CreateEvent {
                title: "Daily standup".to_owned(),
                attendee_ids: Some(vec![member_id.to_string()]),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(15),
                rrule: Some("FREQ=DAILY;COUNT=2".to_owned()),
                reminder_minutes: Some(10),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let (r1, r2) = tokio::join!(
        run_due_jobs_for_org(
            &db.pool,
            &reg,
            org_id,
            Some(KIND_CALENDAR_REMINDER),
            21 * 60,
            100
        ),
        run_due_jobs_for_org(
            &db.pool,
            &reg,
            org_id,
            Some(KIND_CALENDAR_REMINDER),
            21 * 60,
            100
        ),
    );
    r1.unwrap();
    r2.unwrap();

    let mut expected = vec![owner.user_id, member_id];
    expected.sort();
    assert_eq!(outbox_targets(&db.pool, master.id).await, expected);
    assert_eq!(
        job_statuses(&db.pool, master.id).await,
        vec!["completed", "pending"]
    );

    db.finish().await;
}

#[tokio::test]
async fn series_skips_tombstone_fires_moved_exception_and_skips_declined() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let going_id = add_member(&db.pool, org_id, "going").await;
    let declined_id = add_member(&db.pool, org_id, "declined").await;
    let svc = EventService::new(db.pool.clone());
    let reg = reminder_registry();

    let start0 = now_utc_plus_minutes(30);
    let start1 = start0 + SignedDuration::from_hours(24);
    let start2 = start0 + SignedDuration::from_hours(48);
    let master = svc
        .create(
            &owner,
            CreateEvent {
                title: "Ops sync".to_owned(),
                attendee_ids: Some(vec![going_id.to_string(), declined_id.to_string()]),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start0)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                rrule: Some("FREQ=DAILY;COUNT=3".to_owned()),
                reminder_minutes: Some(10),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Mark `declined_id` as declined on the series.
    sqlx::query(
        "UPDATE calendar_event_attendees SET rsvp = 'declined' \
         WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
    )
    .bind(org_id)
    .bind(master.id)
    .bind(declined_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // Cancel occurrence 0 (tombstone).
    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(master.start_at.clone()),
        },
    )
    .await
    .unwrap();

    // Move occurrence 1 two hours later via exception row.
    let moved_start1 = start1 + SignedDuration::from_hours(2);
    let key1 = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:00.000Z",
        start1.to_zoned(TimeZone::UTC).year(),
        start1.to_zoned(TimeZone::UTC).month(),
        start1.to_zoned(TimeZone::UTC).day(),
        start1.to_zoned(TimeZone::UTC).hour(),
        start1.to_zoned(TimeZone::UTC).minute(),
    );
    let exception = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(key1),
                start_local: Some(Some(utc_wall_clock_at(moved_start1))),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Also mark `declined_id` as declined on the exception row (item 14 copies this once Slice A lands).
    sqlx::query(
        "UPDATE calendar_event_attendees SET rsvp = 'declined' \
         WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
    )
    .bind(org_id)
    .bind(exception.id)
    .bind(declined_id)
    .execute(&db.pool)
    .await
    .unwrap();

    // At 21m (occurrence 0's reminder): tombstone skipped -> nothing fires.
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
    assert!(outbox_targets(&db.pool, master.id).await.is_empty());
    assert!(outbox_targets(&db.pool, exception.id).await.is_empty());

    // At 24h + 21m (old occurrence 1's reminder): exception moved +2h, so nothing fires yet.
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
    assert!(outbox_targets(&db.pool, exception.id).await.is_empty());

    // At 26h + 21m (moved exception's reminder): fires for owner + going_id, not declined_id.
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        26 * 3600 + 21 * 60,
        100,
    )
    .await
    .unwrap();
    let mut expected = vec![owner.user_id, going_id];
    expected.sort();
    assert_eq!(outbox_targets(&db.pool, exception.id).await, expected);

    // At 48h + 21m (occurrence 2): fires on master.id, and series has no further occurrences.
    let _ = start2;
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        48 * 3600 + 21 * 60,
        100,
    )
    .await
    .unwrap();
    assert_eq!(outbox_targets(&db.pool, master.id).await, expected);
    assert_eq!(
        job_statuses(&db.pool, master.id).await,
        vec!["completed", "completed"]
    );

    let _ = Caller {
        user_id: going_id,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    };

    db.finish().await;
}

#[tokio::test]
async fn reminder_zero_fires_at_start_and_ended_occurrence_does_not_fire() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let reg = reminder_registry();

    let start = now_utc_plus_minutes(10);
    let at_start = svc
        .create(
            &owner,
            CreateEvent {
                title: "At start".to_owned(),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(15),
                reminder_minutes: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // 11m advances past start (10m) while event is still live (ends at 25m).
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        11 * 60,
        100,
    )
    .await
    .unwrap();
    assert_eq!(
        outbox_targets(&db.pool, at_start.id).await,
        vec![owner.user_id]
    );

    // Second event: ends at start + 5m (15m from now). Sweeper advances 20m (past end_at),
    // so the handler sees end_ts <= now_ts and does NOT fire.
    let ended = svc
        .create(
            &owner,
            CreateEvent {
                title: "Already ended".to_owned(),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(5),
                reminder_minutes: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        20 * 60,
        100,
    )
    .await
    .unwrap();
    assert!(outbox_targets(&db.pool, ended.id).await.is_empty());

    db.finish().await;
}

// Item 18: making one occurrence out-of-office in a series that has a reminder must succeed
// (the exception stores no reminder of its own), the exception still reports the master's
// reminder, and the reminder handler skips that occurrence while the next one still fires.
#[tokio::test]
async fn this_edit_to_out_of_office_in_series_with_reminder_skips_that_occurrence() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let member_id = add_member(&db.pool, org_id, "member").await;
    let svc = EventService::new(db.pool.clone());
    let reg = reminder_registry();

    let start0 = now_utc_plus_minutes(30);
    let start1 = start0 + SignedDuration::from_hours(24);
    let master = svc
        .create(
            &owner,
            CreateEvent {
                title: "Ops sync".to_owned(),
                attendee_ids: Some(vec![member_id.to_string()]),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start0)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                rrule: Some("FREQ=DAILY;COUNT=3".to_owned()),
                reminder_minutes: Some(10),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let key1 = {
        let z = start1.to_zoned(TimeZone::UTC);
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:00.000Z",
            z.year(),
            z.month(),
            z.day(),
            z.hour(),
            z.minute(),
        )
    };
    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(key1.clone()),
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(ex.kind, "ooo");
    // An out-of-office row never carries a reminder, so it reports none instead of the master's.
    assert_eq!(ex.reminder_minutes, None);

    async fn due_instances(pool: &PgPool, master_id: Uuid) -> Vec<String> {
        sqlx::query_scalar::<_, String>(
            "SELECT payload ->> 'instanceStart' FROM outbox_events \
             WHERE event_type = 'calendar.reminder_due' AND payload ->> 'eventId' = $1::text \
             ORDER BY payload ->> 'instanceStart' ASC",
        )
        .bind(master_id)
        .fetch_all(pool)
        .await
        .unwrap()
    }

    // Occurrence 0 fires for owner + member (one outbox row per recipient).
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
    assert_eq!(
        due_instances(&db.pool, master.id).await,
        vec![master.start_at.clone(), master.start_at.clone()]
    );

    // Occurrence 1 is out-of-office: the handler skips it, so nothing new fires.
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
        due_instances(&db.pool, master.id).await,
        vec![master.start_at.clone(), master.start_at.clone()]
    );

    // Occurrence 2 is normal again and still fires.
    run_due_jobs_for_org(
        &db.pool,
        &reg,
        org_id,
        Some(KIND_CALENDAR_REMINDER),
        48 * 3600 + 21 * 60,
        100,
    )
    .await
    .unwrap();
    let fired = due_instances(&db.pool, master.id).await;
    assert_eq!(fired.len(), 4);
    assert!(!fired.iter().any(|k| k == &key1));

    db.finish().await;
}

// A title-only patch addressed to an existing out-of-office exception id in a series that
// has a reminder must succeed (the exception's own stored reminder is null).
#[tokio::test]
async fn title_patch_on_out_of_office_exception_in_series_with_reminder_succeeds() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    let start0 = now_utc_plus_minutes(30);
    let start1 = start0 + SignedDuration::from_hours(24);
    let master = svc
        .create(
            &owner,
            CreateEvent {
                title: "Ops sync".to_owned(),
                is_all_day: Some(false),
                start_local: Some(utc_wall_clock_at(start0)),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                rrule: Some("FREQ=DAILY;COUNT=2".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let key1 = {
        let z = start1.to_zoned(TimeZone::UTC);
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:00.000Z",
            z.year(),
            z.month(),
            z.day(),
            z.hour(),
            z.minute(),
        )
    };
    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(key1),
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Now the series gains a reminder (set directly: going through an `all` edit would delete
    // the live exception). The exception then reports the master's value.
    sqlx::query("UPDATE calendar_events SET reminder_minutes = 10 WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(master.id)
        .execute(&db.pool)
        .await
        .unwrap();

    let renamed = svc
        .update(
            &owner,
            ex.id,
            UpdateEvent {
                title: Some(Some("OOO renamed".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(renamed.title, "OOO renamed");
    assert_eq!(renamed.kind, "ooo");
    assert_eq!(renamed.reminder_minutes, None);

    db.finish().await;
}
