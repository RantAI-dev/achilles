//! SQL persistence, row hydration and cursor helpers for `EventService`.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::FieldError;
use base64ct::{Base64UrlUnpadded, Encoding};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use sqlx::PgConnection;
use uuid::Uuid;

use super::error::CalendarError;
use super::time::{
    effective_time_zone, format_timestamp_ms, instant_in_window_range, parse_event_date,
    project_all_day,
};
use super::types::{CalendarEvent, EventAttendee};
use super::validate::ValidatedEvent;

const EX_ROOM_BOOKING_SLOT: &str = "ex_room_bookings_room_id_slot";

#[derive(Clone, sqlx::FromRow)]
pub(super) struct EventRow {
    pub id: Uuid,
    pub organizer_id: Uuid,
    pub organizer_display_name: String,
    pub layer: String,
    pub team_id: Option<Uuid>,
    pub kind: String,
    pub show_as: String,
    pub visibility: String,
    pub title: String,
    pub description: String,
    pub location: String,
    pub color: String,
    pub room_id: Option<Uuid>,
    pub conference: Option<serde_json::Value>,
    pub agenda_doc_id: Option<Uuid>,
    pub is_all_day: bool,
    pub start_local: Option<String>,
    pub time_zone: Option<String>,
    pub duration_minutes: Option<i32>,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub start_on: Option<String>,
    pub end_on: Option<String>,
    pub sort_at: String,
    pub cancelled_at: Option<String>,
    pub cancelled_by_id: Option<Uuid>,
    pub cancelled_by_display_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub rrule: Option<String>,
    pub series_id: Option<Uuid>,
    pub recurrence_instance_start: Option<String>,
    pub reminder_minutes: Option<i32>,
}

#[derive(sqlx::FromRow)]
struct AttendeeRow {
    event_id: Uuid,
    user_id: Uuid,
    display_name: String,
    rsvp: String,
    proposed_start_at: Option<String>,
    proposed_end_at: Option<String>,
}

pub(super) fn is_no_op(row: &EventRow, valid: &ValidatedEvent, attendees_changed: bool) -> bool {
    !attendees_changed
        && row.title == valid.title
        && row.layer == valid.layer
        && row.team_id == valid.team_id
        && row.kind == valid.kind
        && row.show_as == valid.show_as
        && row.visibility == valid.visibility
        && row.description == valid.description
        && row.location == valid.location
        && row.color == valid.color
        && row.room_id == valid.room_id
        && row.agenda_doc_id == valid.agenda_doc_id
        && row.conference == valid.conference
        && row.is_all_day == valid.is_all_day
        && row.start_local == valid.start_local
        && row.time_zone == valid.time_zone
        && row.duration_minutes == valid.duration_minutes
        && row.start_on == valid.start_on
        && row.end_on == valid.end_on
        && row.reminder_minutes == valid.reminder_minutes
}

pub(super) async fn ensure_team_access(
    tx: &mut PgConnection,
    caller: &Caller,
    team_id: Uuid,
) -> Result<(), ContactsError> {
    if caller.is_org_admin() {
        let exists: Option<(i32,)> =
            sqlx::query_as("SELECT 1 FROM teams WHERE org_id = $1 AND id = $2")
                .bind(caller.org_id)
                .bind(team_id)
                .fetch_optional(&mut *tx)
                .await?;
        if exists.is_none() {
            return Err(ContactsError::field(
                "/teamId",
                "invalid",
                "Team does not exist in this organization.",
            ));
        }
    } else {
        let member: Option<(i32,)> = sqlx::query_as(
            "SELECT 1 FROM team_members WHERE org_id = $1 AND team_id = $2 AND user_id = $3",
        )
        .bind(caller.org_id)
        .bind(team_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if member.is_none() {
            return Err(ContactsError::PermissionDenied);
        }
    }
    Ok(())
}

pub(super) async fn ensure_attendees_exist(
    tx: &mut PgConnection,
    org_id: Uuid,
    attendee_ids: &[Uuid],
) -> Result<(), ContactsError> {
    if attendee_ids.is_empty() {
        return Ok(());
    }
    let active_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT om.user_id \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 AND om.user_id = ANY($2) \
           AND om.deactivated_at IS NULL AND u.status != 'deactivated'",
    )
    .bind(org_id)
    .bind(attendee_ids)
    .fetch_all(&mut *tx)
    .await?;

    let active_set: HashSet<Uuid> = active_ids.into_iter().collect();
    let mut errors = Vec::new();
    for (idx, uid) in attendee_ids.iter().enumerate() {
        if !active_set.contains(uid) {
            errors.push(FieldError {
                field: format!("/attendeeIds/{idx}"),
                code: "invalid".to_owned(),
                message: "Attendee is not an active member of this organization.".to_owned(),
            });
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

/// Takes the booking lock on `room_id` and checks it is active. `FOR NO KEY UPDATE` queues every
/// writer of this room's holds behind one another (and behind an archive), so concurrent inserts
/// never wait on each other inside the exclusion check, where they deadlock. `FOR SHARE` let them
/// all through at once. Foreign-key checks take `FOR KEY SHARE`, which this lock does not block.
/// Cancel and a move to no room delete a hold without this lock on purpose: a deleter never
/// waits on an inserter, so an inserter waiting on that delete cannot close a cycle.
pub(super) async fn lock_active_room_for_booking(
    tx: &mut PgConnection,
    org_id: Uuid,
    room_id: Uuid,
) -> Result<(), ContactsError> {
    let archived: Option<(bool,)> = sqlx::query_as(
        "SELECT (archived_at IS NOT NULL) AS is_archived \
         FROM meeting_rooms WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE",
    )
    .bind(org_id)
    .bind(room_id)
    .fetch_optional(&mut *tx)
    .await?;

    match archived {
        None => Err(ContactsError::field(
            "/roomId",
            "invalid",
            "Meeting room does not exist in this organization.",
        )),
        Some((true,)) => Err(ContactsError::Conflict(
            "Archived meeting rooms cannot be booked.",
        )),
        Some((false,)) => Ok(()),
    }
}

/// Takes the booking lock on a hold's old room, archived or not. An edit that moves a hold to
/// another room locks both rooms in id order, so two holds crossing rooms cannot wait on each other.
pub(super) async fn lock_room_for_booking(
    tx: &mut PgConnection,
    org_id: Uuid,
    room_id: Uuid,
) -> Result<(), ContactsError> {
    sqlx::query("SELECT 1 FROM meeting_rooms WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE")
        .bind(org_id)
        .bind(room_id)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

pub(super) async fn insert_attendees(
    tx: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    organizer_id: Uuid,
    attendee_ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id, rsvp) \
         VALUES ($1, $2, $3, $4, 'accepted')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(event_id)
    .bind(organizer_id)
    .execute(&mut *tx)
    .await?;

    for &uid in attendee_ids {
        sqlx::query(
            "INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id, rsvp) \
             VALUES ($1, $2, $3, $4, 'needs_action')",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(event_id)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

pub(super) async fn sync_attendees(
    tx: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    organizer_id: Uuid,
    next_attendee_ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM calendar_event_attendees \
         WHERE event_id = $1 AND user_id <> $2 AND NOT (user_id = ANY($3))",
    )
    .bind(event_id)
    .bind(organizer_id)
    .bind(next_attendee_ids)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "DELETE FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND user_id <> $3 AND NOT (user_id = ANY($4))",
    )
    .bind(org_id)
    .bind(event_id)
    .bind(organizer_id)
    .bind(next_attendee_ids)
    .execute(&mut *tx)
    .await?;

    for &uid in next_attendee_ids {
        sqlx::query(
            "INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id, rsvp) \
             VALUES ($1, $2, $3, $4, 'needs_action') \
             ON CONFLICT (event_id, user_id) DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(event_id)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

pub(super) async fn clear_attendee_proposals(
    tx: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE calendar_event_attendees \
         SET proposed_start_at = NULL, proposed_end_at = NULL, updated_at = now() \
         WHERE org_id = $1 AND event_id = $2 \
           AND (proposed_start_at IS NOT NULL OR proposed_end_at IS NOT NULL)",
    )
    .bind(org_id)
    .bind(event_id)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub(super) async fn insert_room_booking(
    tx: &mut PgConnection,
    org_id: Uuid,
    room_id: Uuid,
    event_id: Uuid,
    start_at: &str,
    end_at: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO room_bookings (id, org_id, room_id, event_id, recurrence_instance_start, slot) \
         VALUES ($1, $2, $3, $4, NULL, tstzrange($5::timestamptz, $6::timestamptz, '[)'))",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(room_id)
    .bind(event_id)
    .bind(start_at)
    .bind(end_at)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub(super) fn is_booking_conflict(err: &sqlx::Error) -> bool {
    matches!(
        err,
        sqlx::Error::Database(db_err)
            if db_err.code().as_deref() == Some("23P01")
                && db_err.constraint() == Some(EX_ROOM_BOOKING_SLOT)
    )
}

pub(crate) async fn load_caller_tz(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<TimeZone, sqlx::Error> {
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT om.time_zone, s.default_time_zone \
         FROM org_members om \
         LEFT JOIN org_calendar_settings s ON s.org_id = om.org_id \
         WHERE om.org_id = $1 AND om.user_id = $2",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let (member_tz, org_tz) = row.unwrap_or((None, None));
    Ok(effective_time_zone(member_tz.as_deref(), org_tz.as_deref()))
}

pub(super) async fn is_team_member(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
    user_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let found: Option<(i32,)> = sqlx::query_as(
        "SELECT 1 FROM team_members WHERE org_id = $1 AND team_id = $2 AND user_id = $3",
    )
    .bind(org_id)
    .bind(team_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

pub(super) async fn load_event_by_id(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    caller_tz: &TimeZone,
) -> Result<Option<CalendarEvent>, CalendarError> {
    let Some(row) = fetch_event_row(conn, org_id, event_id, false).await? else {
        return Ok(None);
    };
    let attendees = fetch_event_attendees(conn, event_id).await?;
    Ok(Some(row_to_domain(row, attendees, caller_tz)?))
}

macro_rules! select_event_sql {
    ($suffix:literal) => {
        concat!(
            "SELECT e.id, e.organizer_id, u.display_name AS organizer_display_name, \
                    e.layer, e.team_id, e.kind, e.show_as, e.visibility, e.title, \
                    e.description, e.location, e.color, e.room_id, e.conference, \
                    e.agenda_doc_id, e.is_all_day, \
                    to_char(e.start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                    e.time_zone, e.duration_minutes, \
                    to_char(e.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                    to_char(e.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                    to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                    to_char(e.end_on, 'YYYY-MM-DD') AS end_on, \
                    to_char(e.sort_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS sort_at, \
                    to_char(e.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS cancelled_at, \
                    e.cancelled_by_id AS cancelled_by_id, \
                    cb.display_name AS cancelled_by_display_name, \
                    to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                    to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                    e.rrule, e.series_id, \
                    to_char(e.recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recurrence_instance_start, \
                    CASE WHEN e.kind = 'ooo' THEN NULL ELSE COALESCE(e.reminder_minutes, m.reminder_minutes) END AS reminder_minutes \
             FROM calendar_events e \
             JOIN users u ON u.id = e.organizer_id \
             LEFT JOIN users cb ON cb.id = e.cancelled_by_id \
             LEFT JOIN calendar_events m ON m.id = e.series_id AND m.org_id = e.org_id \
             WHERE e.org_id = $1 AND e.id = $2",
            $suffix
        )
    };
}

pub(super) async fn fetch_event_row(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    for_update: bool,
) -> Result<Option<EventRow>, sqlx::Error> {
    let sql: &'static str = if for_update {
        select_event_sql!(" FOR UPDATE OF e")
    } else {
        select_event_sql!("")
    };
    sqlx::query_as(sql)
        .bind(org_id)
        .bind(event_id)
        .fetch_optional(&mut *conn)
        .await
}

pub(super) async fn fetch_event_attendees(
    conn: &mut PgConnection,
    event_id: Uuid,
) -> Result<Vec<EventAttendee>, sqlx::Error> {
    let rows: Vec<AttendeeRow> = sqlx::query_as(
        "SELECT a.event_id, a.user_id, u.display_name, a.rsvp, \
                to_char(a.proposed_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_start_at, \
                to_char(a.proposed_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_end_at \
         FROM calendar_event_attendees a \
         JOIN users u ON u.id = a.user_id \
         WHERE a.event_id = $1 \
         ORDER BY a.user_id ASC",
    )
    .bind(event_id)
    .fetch_all(&mut *conn)
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| EventAttendee {
            user_id: r.user_id,
            display_name: r.display_name,
            rsvp: r.rsvp,
            proposed_start_at: r.proposed_start_at,
            proposed_end_at: r.proposed_end_at,
        })
        .collect())
}

pub(super) async fn fetch_attendees_batch(
    conn: &mut PgConnection,
    event_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<EventAttendee>>, sqlx::Error> {
    if event_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<AttendeeRow> = sqlx::query_as(
        "SELECT a.event_id, a.user_id, u.display_name, a.rsvp, \
                to_char(a.proposed_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_start_at, \
                to_char(a.proposed_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_end_at \
         FROM calendar_event_attendees a \
         JOIN users u ON u.id = a.user_id \
         WHERE a.event_id = ANY($1) \
         ORDER BY a.event_id ASC, a.user_id ASC",
    )
    .bind(event_ids)
    .fetch_all(&mut *conn)
    .await?;

    let mut map: HashMap<Uuid, Vec<EventAttendee>> = HashMap::with_capacity(event_ids.len());
    for r in rows {
        map.entry(r.event_id).or_default().push(EventAttendee {
            user_id: r.user_id,
            display_name: r.display_name,
            rsvp: r.rsvp,
            proposed_start_at: r.proposed_start_at,
            proposed_end_at: r.proposed_end_at,
        });
    }
    Ok(map)
}

pub(super) fn row_to_domain(
    row: EventRow,
    attendees: Vec<EventAttendee>,
    caller_tz: &TimeZone,
) -> Result<CalendarEvent, CalendarError> {
    let (start_at, end_at) = if row.is_all_day {
        let s_str = row.start_on.as_deref().unwrap_or("2000-01-01");
        let e_str = row.end_on.as_deref().unwrap_or("2000-01-01");
        let s_date = parse_event_date(s_str)
            .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
        let e_date = parse_event_date(e_str)
            .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
        let (s_ts, e_ts) = project_all_day(s_date, e_date, caller_tz)
            .map_err(|_| ContactsError::Conflict("Stored event date could not be projected."))?;
        (format_timestamp_ms(s_ts), format_timestamp_ms(e_ts))
    } else {
        (
            row.start_at.unwrap_or_default(),
            row.end_at.unwrap_or_default(),
        )
    };

    Ok(CalendarEvent {
        id: row.id,
        organizer_id: row.organizer_id,
        organizer_display_name: row.organizer_display_name,
        layer: row.layer,
        team_id: row.team_id,
        kind: row.kind,
        show_as: row.show_as,
        visibility: row.visibility,
        title: row.title,
        description: row.description,
        location: row.location,
        color: row.color,
        room_id: row.room_id,
        conference: row.conference,
        agenda_doc_id: row.agenda_doc_id,
        is_all_day: row.is_all_day,
        start_local: row.start_local,
        time_zone: row.time_zone,
        duration_minutes: row.duration_minutes,
        start_at,
        end_at,
        start_on: row.start_on,
        end_on: row.end_on,
        attendees,
        cancelled_at: row.cancelled_at,
        cancelled_by_id: row.cancelled_by_id,
        cancelled_by_display_name: row.cancelled_by_display_name,
        created_at: row.created_at,
        updated_at: row.updated_at,
        rrule: row.rrule,
        series_id: row.series_id,
        recurrence_instance_start: row.recurrence_instance_start,
        reminder_minutes: row.reminder_minutes,
    })
}

pub(super) fn encode_event_cursor(sort_at: &str, id: Uuid) -> String {
    let raw = format!("{sort_at}|{id}");
    Base64UrlUnpadded::encode_string(raw.as_bytes())
}

pub(super) fn decode_event_cursor(cursor: &str) -> Option<(String, Uuid)> {
    let bytes = Base64UrlUnpadded::decode_vec(cursor).ok()?;
    let raw = String::from_utf8(bytes).ok()?;
    let (sort_at, id_str) = raw.split_once('|')?;
    let id = Uuid::parse_str(id_str).ok()?;
    let ts = Timestamp::from_str(sort_at).ok()?;
    if !instant_in_window_range(ts) {
        return None;
    }
    Some((sort_at.to_owned(), id))
}
