//! Read-only preflight classification for `calendar.json`: `Create`, `Skip` or conflict error.

use std::collections::BTreeSet;

use achilles_calendar::events::time::format_timestamp_ms;
use sqlx::PgConnection;
use sqlx::types::Uuid;

use super::super::fixtures::{
    CalendarSettingsSpec, CalendarSpec, EventSpec, ExceptionSpec, HolidaySpec, RoomSpec,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CalendarAction {
    Create,
    Skip,
}

#[derive(Debug, Default)]
pub(crate) struct CalendarPlan {
    pub settings: Option<CalendarAction>,
    pub holidays: Vec<CalendarAction>,
    pub rooms: Vec<CalendarAction>,
    pub events: Vec<CalendarAction>,
    /// Per event, one action for each of its exceptions, in fixture order.
    pub exceptions: Vec<Vec<CalendarAction>>,
}

impl CalendarPlan {
    pub(super) fn created_count(&self) -> usize {
        usize::from(matches!(self.settings, Some(CalendarAction::Create)))
            + self
                .holidays
                .iter()
                .filter(|a| matches!(a, CalendarAction::Create))
                .count()
            + self
                .rooms
                .iter()
                .filter(|a| matches!(a, CalendarAction::Create))
                .count()
            + self
                .events
                .iter()
                .filter(|a| matches!(a, CalendarAction::Create))
                .count()
            + self
                .exception_actions()
                .filter(|a| matches!(a, CalendarAction::Create))
                .count()
    }

    pub(super) fn skipped_count(&self) -> usize {
        usize::from(matches!(self.settings, Some(CalendarAction::Skip)))
            + self
                .holidays
                .iter()
                .filter(|a| matches!(a, CalendarAction::Skip))
                .count()
            + self
                .rooms
                .iter()
                .filter(|a| matches!(a, CalendarAction::Skip))
                .count()
            + self
                .events
                .iter()
                .filter(|a| matches!(a, CalendarAction::Skip))
                .count()
            + self
                .exception_actions()
                .filter(|a| matches!(a, CalendarAction::Skip))
                .count()
    }

    fn exception_actions(&self) -> impl Iterator<Item = &CalendarAction> {
        self.exceptions.iter().flatten()
    }
}

pub(super) async fn plan_calendar(
    conn: &mut PgConnection,
    spec: Option<&CalendarSpec>,
) -> Result<CalendarPlan, String> {
    let Some(spec) = spec else {
        return Ok(CalendarPlan::default());
    };

    let settings = Some(classify_settings(conn, spec.org_id, &spec.settings).await?);

    let mut holidays = Vec::with_capacity(spec.holidays.len());
    for holiday in &spec.holidays {
        holidays.push(classify_holiday(conn, spec.org_id, holiday).await?);
    }

    let mut rooms = Vec::with_capacity(spec.rooms.len());
    for room in &spec.rooms {
        rooms.push(classify_room(conn, spec.org_id, room).await?);
    }

    let mut events = Vec::with_capacity(spec.events.len());
    let mut exceptions = Vec::with_capacity(spec.events.len());
    for ev in &spec.events {
        events.push(classify_event(conn, spec.org_id, ev).await?);
        let mut actions = Vec::with_capacity(ev.exceptions.len());
        for ex in &ev.exceptions {
            actions.push(classify_exception(conn, ev.id, ex).await?);
        }
        exceptions.push(actions);
    }

    Ok(CalendarPlan {
        settings,
        holidays,
        rooms,
        events,
        exceptions,
    })
}

#[derive(sqlx::FromRow)]
struct ExistingSettingsRow {
    id: Uuid,
    work_days: i16,
    work_start_min: i16,
    work_end_min: i16,
    week_starts_on: String,
    default_time_zone: String,
}

async fn classify_settings(
    conn: &mut PgConnection,
    org_id: Uuid,
    spec: &CalendarSettingsSpec,
) -> Result<CalendarAction, String> {
    let existing: Option<ExistingSettingsRow> = sqlx::query_as(
        "SELECT id, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone \
         FROM org_calendar_settings \
         WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some(row) = existing else {
        return Ok(CalendarAction::Create);
    };

    let v = &spec.validated;
    if row.id == spec.id
        && row.work_days == v.working_hours.days_mask
        && row.work_start_min == v.working_hours.start_min
        && row.work_end_min == v.working_hours.end_min
        && row.week_starts_on == v.week_starts_on
        && row.default_time_zone == v.default_time_zone
    {
        Ok(CalendarAction::Skip)
    } else {
        Err(format!(
            "conflict: calendar settings for org {org_id} already exist with different values"
        ))
    }
}

#[derive(sqlx::FromRow)]
struct ExistingHolidayRow {
    org_id: Uuid,
    occurs_on: String,
    name: String,
    kind: String,
}

async fn classify_holiday(
    conn: &mut PgConnection,
    org_id: Uuid,
    spec: &HolidaySpec,
) -> Result<CalendarAction, String> {
    let by_id: Option<ExistingHolidayRow> = sqlx::query_as(
        "SELECT org_id, to_char(occurs_on, 'YYYY-MM-DD') AS occurs_on, name, kind \
         FROM org_holidays WHERE id = $1",
    )
    .bind(spec.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    if let Some(row) = by_id {
        if row.org_id == org_id
            && row.occurs_on == spec.validated.occurs_on
            && row.name == spec.validated.name
            && row.kind == spec.validated.kind
        {
            return Ok(CalendarAction::Skip);
        }
        return Err(format!(
            "conflict: holiday {} already exists with different values",
            spec.id
        ));
    }

    let by_day: Option<(Uuid,)> =
        sqlx::query_as("SELECT id FROM org_holidays WHERE org_id = $1 AND occurs_on = $2::date")
            .bind(org_id)
            .bind(&spec.validated.occurs_on)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| err.to_string())?;

    if let Some((other_id,)) = by_day {
        return Err(format!(
            "conflict: holiday date {} is already taken by {}",
            spec.validated.occurs_on, other_id
        ));
    }

    Ok(CalendarAction::Create)
}

#[derive(sqlx::FromRow)]
struct ExistingRoomRow {
    org_id: Uuid,
    name: String,
    floor: String,
    capacity: i32,
    equipment: Vec<String>,
    color: String,
    approval_required: bool,
    notes: String,
    is_archived: bool,
}

async fn classify_room(
    conn: &mut PgConnection,
    org_id: Uuid,
    spec: &RoomSpec,
) -> Result<CalendarAction, String> {
    let by_id: Option<ExistingRoomRow> = sqlx::query_as(
        "SELECT org_id, name, floor, capacity, equipment, color, approval_required, notes, \
                (archived_at IS NOT NULL) AS is_archived \
         FROM meeting_rooms WHERE id = $1",
    )
    .bind(spec.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    if let Some(row) = by_id {
        let v = &spec.validated;
        if row.org_id == org_id
            && !row.is_archived
            && row.name == v.name
            && row.floor == v.floor
            && row.capacity == v.capacity
            && row.equipment == v.equipment
            && row.color == v.color
            && row.approval_required == v.is_approval_required
            && row.notes == v.notes
        {
            return Ok(CalendarAction::Skip);
        }
        return Err(format!(
            "conflict: meeting room {} already exists with different values or is archived",
            spec.id
        ));
    }

    let by_name: Option<(Uuid,)> = sqlx::query_as(
        "SELECT id FROM meeting_rooms \
         WHERE org_id = $1 AND archived_at IS NULL AND lower(name) = lower($2)",
    )
    .bind(org_id)
    .bind(&spec.validated.name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    if let Some((other_id,)) = by_name {
        return Err(format!(
            "conflict: active meeting room {:?} is already taken by {}",
            spec.validated.name, other_id
        ));
    }

    Ok(CalendarAction::Create)
}

#[derive(sqlx::FromRow)]
struct ExistingEventRow {
    org_id: Uuid,
    organizer_id: Uuid,
    rrule: Option<String>,
    layer: String,
    team_id: Option<Uuid>,
    kind: String,
    show_as: String,
    visibility: String,
    title: String,
    description: String,
    location: String,
    color: String,
    room_id: Option<Uuid>,
    conference: Option<serde_json::Value>,
    agenda_doc_id: Option<Uuid>,
    is_all_day: bool,
    start_local: Option<String>,
    time_zone: Option<String>,
    duration_minutes: Option<i32>,
    start_on: Option<String>,
    end_on: Option<String>,
    is_cancelled: bool,
}

async fn classify_event(
    conn: &mut PgConnection,
    org_id: Uuid,
    spec: &EventSpec,
) -> Result<CalendarAction, String> {
    let existing: Option<ExistingEventRow> = sqlx::query_as(
        "SELECT org_id, organizer_id, rrule, layer, team_id, kind, show_as, visibility, title, \
                description, location, color, room_id, conference, agenda_doc_id, is_all_day, \
                to_char(start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                time_zone, duration_minutes, \
                to_char(start_on, 'YYYY-MM-DD') AS start_on, \
                to_char(end_on, 'YYYY-MM-DD') AS end_on, \
                (cancelled_at IS NOT NULL) AS is_cancelled \
         FROM calendar_events WHERE id = $1",
    )
    .bind(spec.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let v = &spec.validated;
    if let Some(row) = existing {
        let same_row = row.org_id == org_id
            && !row.is_cancelled
            && row.organizer_id == spec.organizer_id
            && row.rrule == spec.canonical_rrule
            && row.layer == v.layer
            && row.team_id == v.team_id
            && row.kind == v.kind
            && row.show_as == v.show_as
            && row.visibility == v.visibility
            && row.title == v.title
            && row.description == v.description
            && row.location == v.location
            && row.color == v.color
            && row.room_id == v.room_id
            && row.conference == v.conference
            && row.agenda_doc_id == v.agenda_doc_id
            && row.is_all_day == v.is_all_day
            && row.start_local == v.start_local
            && row.time_zone == v.time_zone
            && row.duration_minutes == v.duration_minutes
            && row.start_on == v.start_on
            && row.end_on == v.end_on;

        if !same_row {
            return Err(format!(
                "conflict: calendar event {} already exists with different values",
                spec.id
            ));
        }

        let db_attendees: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT user_id, rsvp FROM calendar_event_attendees WHERE event_id = $1",
        )
        .bind(spec.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| err.to_string())?;
        let db_set: BTreeSet<(Uuid, String)> = db_attendees.into_iter().collect();

        let mut expected_set = BTreeSet::new();
        expected_set.insert((spec.organizer_id, "accepted".to_owned()));
        for &uid in &v.attendee_ids {
            expected_set.insert((uid, "needs_action".to_owned()));
        }
        if db_set != expected_set {
            return Err(format!(
                "conflict: calendar event {} attendees differ",
                spec.id
            ));
        }

        if let (Some(room_id), Some(start), Some(end)) = (v.room_id, v.start_at, v.end_at) {
            let start_s = format_timestamp_ms(start);
            let end_s = format_timestamp_ms(end);
            let matching_hold: Option<(i32,)> = sqlx::query_as(
                "SELECT 1 FROM room_bookings \
                 WHERE event_id = $1 AND room_id = $2 \
                   AND recurrence_instance_start IS NULL \
                   AND slot = tstzrange($3::timestamptz, $4::timestamptz, '[)')",
            )
            .bind(spec.id)
            .bind(room_id)
            .bind(&start_s)
            .bind(&end_s)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| err.to_string())?;
            if matching_hold.is_none() {
                return Err(format!(
                    "conflict: calendar event {} room booking differs",
                    spec.id
                ));
            }
        }

        return Ok(CalendarAction::Skip);
    }

    if let (Some(room_id), Some(start), Some(end)) = (v.room_id, v.start_at, v.end_at) {
        let start_s = format_timestamp_ms(start);
        let end_s = format_timestamp_ms(end);
        let overlap: Option<(Uuid,)> = sqlx::query_as(
            "SELECT event_id FROM room_bookings \
             WHERE room_id = $1 AND slot && tstzrange($2::timestamptz, $3::timestamptz, '[)')",
        )
        .bind(room_id)
        .bind(&start_s)
        .bind(&end_s)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| err.to_string())?;
        if let Some((other_event_id,)) = overlap {
            return Err(format!(
                "conflict: room {room_id} already has booking for event {other_event_id}"
            ));
        }
    }

    Ok(CalendarAction::Create)
}

#[derive(sqlx::FromRow)]
struct ExistingExceptionRow {
    title: String,
    start_local: Option<String>,
    is_cancelled: bool,
}

/// An exception is one row per replaced occurrence, keyed by the master and the occurrence's instant.
async fn classify_exception(
    conn: &mut PgConnection,
    master_id: Uuid,
    spec: &ExceptionSpec,
) -> Result<CalendarAction, String> {
    let existing: Option<ExistingExceptionRow> = sqlx::query_as(
        "SELECT title, \
                to_char(start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                (cancelled_at IS NOT NULL) AS is_cancelled \
         FROM calendar_events \
         WHERE series_id = $1 AND recurrence_instance_start = $2::timestamptz",
    )
    .bind(master_id)
    .bind(&spec.instance_start)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some(row) = existing else {
        return Ok(CalendarAction::Create);
    };
    if row.is_cancelled
        || row.title != spec.title
        || row.start_local.as_deref() != Some(spec.start_local.as_str())
    {
        return Err(format!(
            "conflict: calendar event {master_id} already has an exception at {} with different values",
            spec.instance_start
        ));
    }
    Ok(CalendarAction::Skip)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_plan_counts_created_and_skipped() {
        let plan = CalendarPlan {
            settings: Some(CalendarAction::Create),
            holidays: vec![CalendarAction::Create, CalendarAction::Skip],
            rooms: vec![
                CalendarAction::Skip,
                CalendarAction::Skip,
                CalendarAction::Create,
            ],
            events: vec![CalendarAction::Create, CalendarAction::Skip],
            exceptions: vec![vec![CalendarAction::Create], vec![CalendarAction::Skip]],
        };
        assert_eq!(plan.created_count(), 5);
        assert_eq!(plan.skipped_count(), 5);
        assert_eq!(CalendarPlan::default().created_count(), 0);
        assert_eq!(CalendarPlan::default().skipped_count(), 0);
    }
}
