//! The stored occurrences that a "following" or "all" series edit replaces, for a room check that
//! leaves out `rrule`. The form sends no rule until its series has loaded, so the check expands the
//! rule the series stores.

use achilles_contacts::ContactsError;
use jiff::Timestamp;
use sqlx::PgConnection;
use uuid::Uuid;

use super::error::CalendarError;
use super::recurrence::{parse_row_rule, series_start_from_row};
use super::rrule::{Occurrence, expand};
use super::store::{EventRow, fetch_event_row};
use super::time::{format_timestamp_ms, parse_rfc3339_instant};

/// The `[start, end)` instants of each stored occurrence the edit replaces, as wire strings. A
/// "following" edit starts at `instance_start`; an "all" edit (`None`) starts at the first occurrence.
///
/// Empty unless `series_id` is a timed series master that `organizer_id` organizes: nobody else's rule
/// is expanded for the caller, and an all-day series holds no room.
pub(super) async fn stored_tail_spans(
    conn: &mut PgConnection,
    org_id: Uuid,
    organizer_id: Uuid,
    series_id: Uuid,
    instance_start: Option<&str>,
) -> Result<Vec<(String, String)>, CalendarError> {
    let Some(master) = fetch_event_row(conn, org_id, series_id, false).await? else {
        return Ok(Vec::new());
    };
    if master.organizer_id != organizer_id
        || master.series_id.is_some()
        || master.is_all_day
        || master.rrule.is_none()
    {
        return Ok(Vec::new());
    }
    let tail_from = match instance_start {
        Some(raw) => Some(
            parse_rfc3339_instant(raw)
                .map_err(|msg| ContactsError::field("/instanceStart", "invalid_format", msg))?,
        ),
        None => None,
    };
    Ok(master_tail_spans(&master, tail_from))
}

/// The stored occurrences of `master` from `tail_from` on. A row whose start or rule does not parse
/// gives none, so the check lists only the request's own slot, as the demo transport does. A 409
/// here would block every edit of the series, and the check cannot repair the row.
fn master_tail_spans(master: &EventRow, tail_from: Option<Timestamp>) -> Vec<(String, String)> {
    let parsed = series_start_from_row(master)
        .and_then(|start| parse_row_rule(master, &start).map(|rule| (start, rule)));
    let (start, rule) = match parsed {
        Ok(parsed) => parsed,
        Err(err) => {
            tracing::warn!(series_id = %master.id, error = %err, "room check skipped the stored tail of a series that does not parse");
            return Vec::new();
        }
    };
    // The expansion counts from the stored start, so COUNT and UNTIL keep the series' own last date.
    expand(&rule, &start, None)
        .into_iter()
        .filter_map(|occ| match occ {
            Occurrence::Timed {
                start: occ_start,
                end,
                ..
            } if tail_from.is_none_or(|from| occ_start >= from) => {
                Some((format_timestamp_ms(occ_start), format_timestamp_ms(end)))
            }
            Occurrence::Timed { .. } | Occurrence::AllDay { .. } => None,
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    /// A one-hour series from Monday 2027-01-04 10:00 in Jakarta, with the given stored rule, start and zone.
    fn master_row(rrule: &str, start_local: Option<&str>, time_zone: Option<&str>) -> EventRow {
        EventRow {
            id: Uuid::from_u128(1),
            organizer_id: Uuid::from_u128(2),
            organizer_display_name: String::from("Alex"),
            layer: String::from("personal"),
            team_id: None,
            kind: String::from("event"),
            show_as: String::from("busy"),
            visibility: String::from("default"),
            title: String::from("Platform standup"),
            description: String::new(),
            location: String::new(),
            color: String::new(),
            room_id: None,
            conference: None,
            agenda_doc_id: None,
            is_all_day: false,
            start_local: start_local.map(str::to_owned),
            time_zone: time_zone.map(str::to_owned),
            duration_minutes: Some(60),
            start_at: None,
            end_at: None,
            start_on: None,
            end_on: None,
            sort_at: String::new(),
            cancelled_at: None,
            cancelled_by_id: None,
            cancelled_by_display_name: None,
            created_at: String::new(),
            updated_at: String::new(),
            rrule: Some(rrule.to_owned()),
            series_id: None,
            recurrence_instance_start: None,
            reminder_minutes: None,
        }
    }

    #[test]
    fn a_valid_master_lists_its_occurrences_from_the_instance_on() {
        let row = master_row(
            "FREQ=WEEKLY;COUNT=6",
            Some("2027-01-04T10:00:00"),
            Some("Asia/Jakarta"),
        );
        assert_eq!(master_tail_spans(&row, None).len(), 6);
        let from = parse_rfc3339_instant("2027-01-18T03:00:00Z").expect("instant");
        let tail = master_tail_spans(&row, Some(from));
        assert_eq!(tail.len(), 4);
        assert_eq!(
            tail.first().map(|span| span.0.as_str()),
            Some("2027-01-18T03:00:00.000Z")
        );
    }

    #[test]
    fn a_rule_that_does_not_parse_gives_no_tail() {
        let row = master_row(
            "FREQ=NOPE",
            Some("2027-01-04T10:00:00"),
            Some("Asia/Jakarta"),
        );
        assert!(master_tail_spans(&row, None).is_empty());
    }

    #[test]
    fn a_start_that_does_not_parse_gives_no_tail() {
        let row = master_row(
            "FREQ=WEEKLY;COUNT=6",
            Some("not a time"),
            Some("Asia/Jakarta"),
        );
        assert!(master_tail_spans(&row, None).is_empty());
    }

    #[test]
    fn a_missing_time_zone_gives_no_tail() {
        let row = master_row("FREQ=WEEKLY;COUNT=6", Some("2027-01-04T10:00:00"), None);
        assert!(master_tail_spans(&row, None).is_empty());
    }
}
