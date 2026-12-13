//! Recurring-event holds, window expansion, scoped edits, and scoped cancellation.

pub mod cancel;
pub mod edit;
pub(crate) mod edit_master;
pub(super) mod exception_insert;
pub mod holds;
mod singles;
mod tombstones;
pub(super) mod until;
pub mod window;

use achilles_contacts::ContactsError;
use jiff::Timestamp;
use jiff::civil::Date;
use sqlx::PgConnection;
use uuid::Uuid;

use super::error::CalendarError;
use super::rrule::{Occurrence, Rule, SeriesStart, expand, parse_stored_rule};
use super::store::EventRow;
use super::time::{
    format_timestamp_ms, parse_event_date, parse_rfc3339_instant, parse_wall_clock,
    resolve_allowlisted_tz,
};
use super::validate::{ExistingEventValues, ValidatedEvent};

pub(super) fn series_start_from_validated(
    valid: &ValidatedEvent,
) -> Result<SeriesStart, ContactsError> {
    if valid.is_all_day {
        let start_on = valid
            .start_on
            .as_deref()
            .ok_or_else(|| ContactsError::field("/startOn", "required", "startOn is required."))?;
        let end_on = valid
            .end_on
            .as_deref()
            .ok_or_else(|| ContactsError::field("/endOn", "required", "endOn is required."))?;
        let start_on = parse_event_date(start_on)
            .map_err(|msg| ContactsError::field("/startOn", "invalid_format", msg))?;
        let end_on = parse_event_date(end_on)
            .map_err(|msg| ContactsError::field("/endOn", "invalid_format", msg))?;
        Ok(SeriesStart::AllDay { start_on, end_on })
    } else {
        let start_local = valid.start_local.as_deref().ok_or_else(|| {
            ContactsError::field("/startLocal", "required", "startLocal is required.")
        })?;
        let time_zone = valid.time_zone.as_deref().ok_or_else(|| {
            ContactsError::field("/timeZone", "required", "timeZone is required.")
        })?;
        let duration_minutes = valid.duration_minutes.ok_or_else(|| {
            ContactsError::field(
                "/durationMinutes",
                "required",
                "durationMinutes is required.",
            )
        })?;
        let (dt, _) = parse_wall_clock(start_local)
            .map_err(|msg| ContactsError::field("/startLocal", "invalid_format", msg))?;
        let tz = resolve_allowlisted_tz(time_zone)
            .map_err(|msg| ContactsError::field("/timeZone", "invalid", msg))?;
        Ok(SeriesStart::Timed {
            start_local: dt,
            tz,
            duration_minutes: i64::from(duration_minutes),
        })
    }
}

pub(super) fn series_start_from_row(row: &EventRow) -> Result<SeriesStart, CalendarError> {
    if row.is_all_day {
        let start_on = row
            .start_on
            .as_deref()
            .ok_or(ContactsError::Conflict("Stored event date is missing."))?;
        let end_on = row
            .end_on
            .as_deref()
            .ok_or(ContactsError::Conflict("Stored event date is missing."))?;
        let start_on = parse_event_date(start_on)
            .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
        let end_on = parse_event_date(end_on)
            .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
        Ok(SeriesStart::AllDay { start_on, end_on })
    } else {
        let start_local = row
            .start_local
            .as_deref()
            .ok_or(ContactsError::Conflict("Stored startLocal is missing."))?;
        let time_zone = row
            .time_zone
            .as_deref()
            .ok_or(ContactsError::Conflict("Stored timeZone is missing."))?;
        let duration_minutes = row.duration_minutes.ok_or(ContactsError::Conflict(
            "Stored durationMinutes is missing.",
        ))?;
        let (dt, _) = parse_wall_clock(start_local)
            .map_err(|_| ContactsError::Conflict("Stored startLocal is invalid."))?;
        let tz = resolve_allowlisted_tz(time_zone)
            .map_err(|_| ContactsError::Conflict("Stored timeZone is invalid."))?;
        Ok(SeriesStart::Timed {
            start_local: dt,
            tz,
            duration_minutes: i64::from(duration_minutes),
        })
    }
}

pub(super) fn parse_row_rule(row: &EventRow, start: &SeriesStart) -> Result<Rule, CalendarError> {
    let raw = row
        .rrule
        .as_deref()
        .ok_or(ContactsError::Conflict("Stored rrule is missing."))?;
    parse_stored_rule(raw, start, row.room_id.is_some())
        .map_err(|_| ContactsError::Conflict("Stored rrule is invalid.").into())
}

/// Computes `recurrence_end_at` for a series: `None` if unbounded, the last occurrence's end for
/// bounded timed series, or `last_end_on + 2 days` at `00:00:00Z` for bounded all-day series.
#[must_use]
pub(super) fn compute_recurrence_end_at(rule: &Rule, start: &SeriesStart) -> Option<Timestamp> {
    if !rule.is_bounded() {
        return None;
    }
    let occs = expand(rule, start, None);
    match occs.last()? {
        Occurrence::Timed { end, .. } => Some(*end),
        Occurrence::AllDay { end_on, .. } => all_day_recurrence_end(*end_on),
    }
}

fn all_day_recurrence_end(end_on: Date) -> Option<Timestamp> {
    let plus_two = end_on.tomorrow().ok()?.tomorrow().ok()?;
    plus_two
        .at(0, 0, 0, 0)
        .to_zoned(jiff::tz::TimeZone::UTC)
        .ok()
        .map(|z| z.timestamp())
}

pub(super) fn existing_values_from_row(
    row: &EventRow,
    non_org_attendees: Vec<Uuid>,
) -> ExistingEventValues {
    ExistingEventValues {
        title: row.title.clone(),
        layer: row.layer.clone(),
        team_id: row.team_id,
        kind: row.kind.clone(),
        show_as: row.show_as.clone(),
        visibility: row.visibility.clone(),
        description: row.description.clone(),
        location: row.location.clone(),
        color: row.color.clone(),
        room_id: row.room_id,
        agenda_doc_id: row.agenda_doc_id,
        conference: row.conference.clone(),
        attendee_ids: non_org_attendees,
        is_all_day: row.is_all_day,
        start_local: row.start_local.clone(),
        time_zone: row.time_zone.clone(),
        duration_minutes: row.duration_minutes,
        start_on: row.start_on.clone(),
        end_on: row.end_on.clone(),
        reminder_minutes: row.reminder_minutes,
    }
}

pub(super) fn shift_existing_values_to_occurrence(
    master: &ExistingEventValues,
    occ: &Occurrence,
) -> ExistingEventValues {
    let mut shifted = master.clone();
    match occ {
        Occurrence::Timed { start_local, .. } => {
            shifted.start_local = Some(format_wall_clock(*start_local));
        }
        Occurrence::AllDay { start_on, end_on } => {
            shifted.start_on = Some(crate::date::format_date(*start_on));
            shifted.end_on = Some(crate::date::format_date(*end_on));
        }
    }
    shifted
}

pub(super) fn format_wall_clock(dt: jiff::civil::DateTime) -> String {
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

pub(super) fn parse_row_instance_key(row: &EventRow) -> Result<Option<Timestamp>, CalendarError> {
    row.recurrence_instance_start
        .as_deref()
        .map(|s| {
            parse_rfc3339_instant(s).map_err(|_| {
                ContactsError::Conflict("Stored recurrenceInstanceStart is invalid.").into()
            })
        })
        .transpose()
}

pub(super) fn format_opt_ts(ts: Option<Timestamp>) -> Option<String> {
    ts.map(format_timestamp_ms)
}

pub(super) async fn fetch_addressed_series_id(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
) -> Result<Option<Option<Uuid>>, sqlx::Error> {
    sqlx::query_scalar("SELECT series_id FROM calendar_events WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(event_id)
        .fetch_optional(&mut *conn)
        .await
}

macro_rules! select_exceptions_sql {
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
                    CASE WHEN e.kind = 'ooo' THEN NULL ELSE COALESCE(e.reminder_minutes, (SELECT m.reminder_minutes FROM calendar_events m WHERE m.id = e.series_id AND m.org_id = e.org_id)) END AS reminder_minutes \
             FROM calendar_events e \
             JOIN users u ON u.id = e.organizer_id \
             LEFT JOIN users cb ON cb.id = e.cancelled_by_id \
             WHERE e.org_id = $1 AND e.series_id = $2 \
             ORDER BY e.id ASC",
            $suffix
        )
    };
}

/// The series' exception rows without taking their locks, for a lock-free first read on a
/// pooled connection: a caller that cannot wait must not reach `FOR UPDATE` here.
pub(super) async fn fetch_series_exceptions(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
) -> Result<Vec<EventRow>, sqlx::Error> {
    sqlx::query_as(select_exceptions_sql!(""))
        .bind(org_id)
        .bind(master_id)
        .fetch_all(&mut *conn)
        .await
}

pub(super) async fn fetch_series_exceptions_for_update(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
) -> Result<Vec<EventRow>, sqlx::Error> {
    sqlx::query_as(select_exceptions_sql!(" FOR UPDATE OF e"))
        .bind(org_id)
        .bind(master_id)
        .fetch_all(&mut *conn)
        .await
}
