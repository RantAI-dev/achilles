//! The stored occurrences that a "following" or "all" series edit replaces, for a room check that
//! leaves out `rrule`. The form sends no rule until its series has loaded, so the check expands the
//! rule the series stores.

use achilles_contacts::ContactsError;
use sqlx::PgConnection;
use uuid::Uuid;

use super::error::CalendarError;
use super::recurrence::{parse_row_rule, series_start_from_row};
use super::rrule::{Occurrence, expand};
use super::store::fetch_event_row;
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
    let start = series_start_from_row(&master)?;
    let rule = parse_row_rule(&master, &start)?;
    let tail_from = match instance_start {
        Some(raw) => Some(
            parse_rfc3339_instant(raw)
                .map_err(|msg| ContactsError::field("/instanceStart", "invalid_format", msg))?,
        ),
        None => None,
    };
    // The expansion counts from the stored start, so COUNT and UNTIL keep the series' own last date.
    Ok(expand(&rule, &start, None)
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
        .collect())
}
