#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `achilles-calendar` (`--features pg-tests`).

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "postgres/events.rs"]
mod events;

#[path = "postgres/room_swaps.rs"]
mod room_swaps;

#[path = "postgres/recurrence.rs"]
mod recurrence;

#[path = "postgres/all_keeps_tombstones.rs"]
mod all_keeps_tombstones;

#[path = "postgres/split_keeps_tombstones.rs"]
mod split_keeps_tombstones;

#[path = "postgres/conference.rs"]
mod conference;

#[path = "postgres/occurrence_conference.rs"]
mod occurrence_conference;

#[path = "postgres/occurrence_conference_split.rs"]
mod occurrence_conference_split;

#[path = "postgres/reminders.rs"]
mod reminders;

#[path = "postgres/rsvp.rs"]
mod rsvp;

#[path = "postgres/room_media.rs"]
mod room_media;

#[path = "postgres/room_media_reclaim.rs"]
mod room_media_reclaim;

#[path = "../../achilles-blobs/tests/support/unready.rs"]
mod unready;

#[path = "postgres/room_media_unready.rs"]
mod room_media_unready;

#[path = "postgres/cancelled_events.rs"]
mod cancelled_events;

#[path = "postgres/series_noop_organizer.rs"]
mod series_noop_organizer;

#[path = "postgres/series_end_date.rs"]
mod series_end_date;

#[path = "postgres/split_lock_timeout.rs"]
mod split_lock_timeout;

#[path = "postgres/guest_room_booking_audit.rs"]
mod guest_room_booking_audit;

#[path = "postgres/guest_edit_support.rs"]
mod guest_edit_support;

#[path = "postgres/guest_room_edit_keeps_booking.rs"]
mod guest_room_edit_keeps_booking;

#[path = "postgres/guest_room_edit_rebuilds_holds.rs"]
mod guest_room_edit_rebuilds_holds;

#[path = "postgres/guest_room_edit_team_attendees.rs"]
mod guest_room_edit_team_attendees;

#[path = "postgres/guest_split_meeting.rs"]
mod guest_split_meeting;

#[path = "postgres/idempotency.rs"]
mod idempotency;

use achilles_auth::OrgRole;
use achilles_calendar::{
    Caller, ContactsError, CreateHoliday, CreateRoom, HolidayService, ListHolidaysQuery,
    RoomService, SettingsService, UpdateCalendarSettings,
};
use achilles_contacts::profile::WorkingHours;
use pg::TestDb;
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

async fn setup_org_and_users(pool: &PgPool) -> (Uuid, Caller, Caller) {
    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let guest_id = Uuid::now_v7();

    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind("Calendar Test Org")
        .execute(pool)
        .await
        .unwrap();

    for (uid, role) in [(owner_id, "owner"), (guest_id, "guest")] {
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(uid)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(uid)
            .bind(role)
            .execute(pool)
            .await
            .unwrap();
    }

    let owner = Caller {
        user_id: owner_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let guest = Caller {
        user_id: guest_id,
        org_id,
        role: OrgRole::Guest,
        request_id: None,
    };
    (org_id, owner, guest)
}

#[tokio::test]
async fn guest_blocked_audit_rows_record_outcome_actor_object_and_operation() {
    let db = TestDb::new().await;
    let (org_id, _owner, guest) = setup_org_and_users(&db.pool).await;
    let rooms = RoomService::new(db.pool.clone());

    let room_id = Uuid::now_v7();
    rooms
        .record_guest_blocked(&guest, Some(room_id), "read")
        .await
        .unwrap();
    rooms
        .record_guest_blocked(&guest, None, "list")
        .await
        .unwrap();
    rooms
        .record_guest_blocked(&guest, Some(Uuid::nil()), "update")
        .await
        .unwrap();

    type BlockedAuditRow = (String, String, Option<String>, Option<Uuid>, Value);
    let rows: Vec<BlockedAuditRow> = sqlx::query_as(
        "SELECT outcome, actor_type, object_type, object_id, metadata \
         FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked' \
         ORDER BY created_at ASC, id ASC",
    )
    .bind(org_id)
    .fetch_all(&db.pool)
    .await
    .unwrap();

    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].0, "blocked");
    assert_eq!(rows[0].1, "guest");
    assert_eq!(rows[0].2.as_deref(), Some("meeting_room"));
    assert_eq!(rows[0].3, Some(room_id));
    assert_eq!(rows[0].4["operation"], "read");

    assert_eq!(rows[1].0, "blocked");
    assert_eq!(rows[1].1, "guest");
    assert_eq!(rows[1].2.as_deref(), Some("meeting_room"));
    assert_eq!(rows[1].3, None);
    assert_eq!(rows[1].4["operation"], "list");

    assert_eq!(rows[2].0, "blocked");
    assert_eq!(rows[2].1, "guest");
    assert_eq!(rows[2].2.as_deref(), Some("meeting_room"));
    assert_eq!(rows[2].3, None);
    assert_eq!(rows[2].4["operation"], "update");

    db.finish().await;
}

#[tokio::test]
async fn settings_first_patch_race_preserves_both_updates() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc_a = SettingsService::new(db.pool.clone());
    let svc_b = SettingsService::new(db.pool.clone());

    let owner_a = owner.clone();
    let owner_b = owner.clone();

    let patch_a = UpdateCalendarSettings {
        week_starts_on: Some(Some("sunday".to_owned())),
        ..Default::default()
    };
    let patch_b = UpdateCalendarSettings {
        default_time_zone: Some(Some("Asia/Tokyo".to_owned())),
        working_hours: Some(Some(WorkingHours {
            days: vec![1, 2, 3, 4],
            start: "08:00".to_owned(),
            end: "16:30".to_owned(),
        })),
        ..Default::default()
    };

    let (res_a, res_b) = tokio::join!(
        svc_a.update(&owner_a, patch_a),
        svc_b.update(&owner_b, patch_b),
    );
    res_a.unwrap();
    res_b.unwrap();

    let final_settings = svc_a.get(&owner).await.unwrap();
    assert_eq!(final_settings.week_starts_on, "sunday");
    assert_eq!(final_settings.default_time_zone, "Asia/Tokyo");
    assert_eq!(
        final_settings.working_hours,
        WorkingHours {
            days: vec![1, 2, 3, 4],
            start: "08:00".to_owned(),
            end: "16:30".to_owned(),
        }
    );

    db.finish().await;
}

#[tokio::test]
async fn concurrent_duplicate_holiday_and_room_map_to_conflict_never_500() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;

    let holidays = HolidayService::new(db.pool.clone());
    let (h1, h2) = tokio::join!(
        holidays.create(
            &owner,
            CreateHoliday {
                occurs_on: "2027-08-17".to_owned(),
                name: "Holiday A".to_owned(),
                kind: "public".to_owned(),
            }
        ),
        holidays.create(
            &owner,
            CreateHoliday {
                occurs_on: "2027-08-17".to_owned(),
                name: "Holiday B".to_owned(),
                kind: "company".to_owned(),
            }
        ),
    );
    let holiday_conflicts = [h1, h2]
        .into_iter()
        .filter(|r| matches!(r, Err(ContactsError::Conflict(_))))
        .count();
    assert_eq!(holiday_conflicts, 1);

    let rooms = RoomService::new(db.pool.clone());
    let (r1, r2) = tokio::join!(
        rooms.create(
            &owner,
            CreateRoom {
                name: "Focus Pod".to_owned(),
                floor: None,
                capacity: 4,
                equipment: None,
                color: None,
                is_approval_required: None,
                notes: None,
            }
        ),
        rooms.create(
            &owner,
            CreateRoom {
                name: "focus pod".to_owned(),
                floor: None,
                capacity: 6,
                equipment: None,
                color: None,
                is_approval_required: None,
                notes: None,
            }
        ),
    );
    let room_conflicts = [r1, r2]
        .into_iter()
        .filter(|r| matches!(r, Err(ContactsError::Conflict(_))))
        .count();
    assert_eq!(room_conflicts, 1);

    db.finish().await;
}

#[tokio::test]
async fn holiday_dates_read_as_iso_under_any_date_style() {
    use std::str::FromStr as _;

    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let (name,): (String,) = sqlx::query_as("SELECT current_database()")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    // sqlx asks for `ISO` at connect; a session that changes it renders a date cast to text as
    // `17/08/2027`, which is what the service must not depend on.
    let options = sqlx::postgres::PgConnectOptions::from_str(&url)
        .unwrap()
        .database(&name);
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::raw_sql("SET DateStyle = 'SQL, DMY'")
                    .execute(conn)
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(options)
        .await
        .unwrap();

    let holidays = HolidayService::new(pool.clone());
    let created = holidays
        .create(
            &owner,
            CreateHoliday {
                occurs_on: "2027-08-17".to_owned(),
                name: "Independence Day".to_owned(),
                kind: "public".to_owned(),
            },
        )
        .await
        .unwrap();
    assert_eq!(created.occurs_on, "2027-08-17");
    let page = holidays
        .list(
            &owner,
            ListHolidaysQuery::parse(None, None, None, None).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page.data[0].occurs_on, "2027-08-17");

    pool.close().await;
    db.finish().await;
}
