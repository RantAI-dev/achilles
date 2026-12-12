//! Shared helpers for the guest room-edit suites: a member organizer who is demoted to
//! guest in `org_members`, plus slot, event and blocked-audit snapshots. Each suite keeps
//! its own fixture and request id; the assertions here take the request id they expect.

use achilles_auth::OrgRole;
use achilles_calendar::{Caller, CreateRoom, RoomService};
use achilles_core::request_id::RequestId;
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

pub(crate) async fn member(pool: &PgPool, org_id: Uuid) -> Caller {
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

pub(crate) async fn demote_to_guest(pool: &PgPool, member: &Caller, request_id: &str) -> Caller {
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(member.org_id)
        .bind(member.user_id)
        .execute(pool)
        .await
        .unwrap();
    Caller {
        user_id: member.user_id,
        org_id: member.org_id,
        role: OrgRole::Guest,
        request_id: Some(RequestId::from_header(Some(request_id))),
    }
}

pub(crate) async fn room(pool: &PgPool, owner: &Caller, name: &str) -> Uuid {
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

pub(crate) type SlotSnapshot = Vec<(String, Option<String>, String, String)>;

/// The booked slots of the org as `(room, instance key, start, end)`, ignoring which event
/// row holds them: a scoped edit may move a hold to an exception or a new series row without
/// changing the booking.
pub(crate) async fn slots(pool: &PgPool, org_id: Uuid) -> SlotSnapshot {
    sqlx::query_as(
        "SELECT room_id::text, \
                to_char(recurrence_instance_start AT TIME ZONE 'UTC', \
                        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(upper(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM room_bookings WHERE org_id = $1 \
         ORDER BY recurrence_instance_start NULLS FIRST, room_id, lower(slot)",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Every event of the organization, so a split or a new changed occurrence shows too.
pub(crate) async fn events_snapshot(pool: &PgPool, org_id: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT concat_ws('|', id::text, title, layer, coalesce(team_id::text, ''), \
                coalesce(room_id::text, ''), coalesce(rrule, ''), \
                coalesce(start_at::text, ''), coalesce(end_at::text, ''), \
                coalesce(series_id::text, ''), coalesce(recurrence_instance_start::text, ''), \
                coalesce(cancelled_at::text, '')) \
         FROM calendar_events WHERE org_id = $1 ORDER BY id",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

type BlockedRow = (
    String,
    String,
    Option<String>,
    Option<Uuid>,
    Option<String>,
    Value,
);

pub(crate) async fn assert_one_blocked_audit(
    pool: &PgPool,
    org_id: Uuid,
    room_id: Uuid,
    request_id: &str,
) {
    let rows: Vec<BlockedRow> = sqlx::query_as(
        "SELECT outcome, actor_type, object_type, object_id, request_id, metadata \
         FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked' \
         ORDER BY created_at ASC, id ASC",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 1, "exactly one blocked audit row: {rows:?}");
    assert_eq!(rows[0].0, "blocked");
    assert_eq!(rows[0].1, "guest");
    assert_eq!(rows[0].2.as_deref(), Some("meeting_room"));
    assert_eq!(rows[0].3, Some(room_id));
    assert_eq!(rows[0].4.as_deref(), Some(request_id));
    assert_eq!(rows[0].5["operation"], "event_update");
}

pub(crate) async fn assert_no_blocked_audit(pool: &PgPool, org_id: Uuid) {
    let blocked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.room_booking_blocked'",
    )
    .bind(org_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(blocked, 0, "no blocked audit row may be written");
}
