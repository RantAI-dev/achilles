//! Wall-clock parsing, zone resolution, all-day projection, and 93-day window validation.

use std::str::FromStr;

use achilles_contacts::time_zones;
use achilles_core::error::FieldError;
use jiff::SignedDuration;
use jiff::Timestamp;
use jiff::civil::{Date, DateTime, Time};
use jiff::tz::TimeZone;

use crate::date::{format_date, parse_date};

pub const MIN_YEAR: i16 = 2000;
pub const MAX_YEAR: i16 = 2099;
pub const MAX_DURATION_MINUTES: i64 = 10_080;
pub const MAX_ALL_DAY_SPAN_DAYS: i32 = 365;
pub const MAX_WINDOW_SECONDS: i64 = 93 * 86_400;
pub const DEFAULT_TIME_ZONE: &str = "Asia/Jakarta";

/// Formats a `jiff::Timestamp` in UTC with exact millisecond precision (`YYYY-MM-DDTHH:MM:SS.MMMZ`).
#[must_use]
pub fn format_timestamp_ms(ts: Timestamp) -> String {
    let dt = ts.to_zoned(TimeZone::UTC).datetime();
    let ms = dt.subsec_nanosecond() / 1_000_000;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        ms
    )
}

/// Parses a `YYYY-MM-DDTHH:MM:SS` wall clock in years `2000..=2099`.
pub fn parse_wall_clock(raw: &str) -> Result<(DateTime, String), &'static str> {
    let bytes = raw.as_bytes();
    if bytes.len() != 19
        || bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || bytes.get(10) != Some(&b'T')
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return Err("Use YYYY-MM-DDTHH:MM:SS.");
    }
    let date_part = raw.get(0..10).ok_or("Use YYYY-MM-DDTHH:MM:SS.")?;
    let date = parse_date(date_part)?;
    if !(MIN_YEAR..=MAX_YEAR).contains(&date.year()) {
        return Err("Dates must fall between 2000 and 2099.");
    }
    let hour_str = raw.get(11..13).ok_or("Use YYYY-MM-DDTHH:MM:SS.")?;
    let min_str = raw.get(14..16).ok_or("Use YYYY-MM-DDTHH:MM:SS.")?;
    let sec_str = raw.get(17..19).ok_or("Use YYYY-MM-DDTHH:MM:SS.")?;
    if !hour_str.bytes().all(|b| b.is_ascii_digit())
        || !min_str.bytes().all(|b| b.is_ascii_digit())
        || !sec_str.bytes().all(|b| b.is_ascii_digit())
    {
        return Err("Use YYYY-MM-DDTHH:MM:SS.");
    }
    let hour: i8 = hour_str.parse().map_err(|_| "Use YYYY-MM-DDTHH:MM:SS.")?;
    let minute: i8 = min_str.parse().map_err(|_| "Use YYYY-MM-DDTHH:MM:SS.")?;
    let second: i8 = sec_str.parse().map_err(|_| "Use YYYY-MM-DDTHH:MM:SS.")?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=59).contains(&second) {
        return Err("Use a valid wall-clock time in YYYY-MM-DDTHH:MM:SS.");
    }
    let dt = DateTime::new(
        date.year(),
        date.month(),
        date.day(),
        hour,
        minute,
        second,
        0,
    )
    .map_err(|_| "Use a valid wall-clock time in YYYY-MM-DDTHH:MM:SS.")?;
    Ok((dt, raw.to_owned()))
}

/// Parses a `YYYY-MM-DD` date in years `2000..=2099`.
pub fn parse_event_date(raw: &str) -> Result<Date, &'static str> {
    let date = parse_date(raw)?;
    if !(MIN_YEAR..=MAX_YEAR).contains(&date.year()) {
        return Err("Dates must fall between 2000 and 2099.");
    }
    Ok(date)
}

/// Resolves a time zone name against the `achilles-contacts` allowlist and `jiff`.
pub fn resolve_allowlisted_tz(raw: &str) -> Result<TimeZone, &'static str> {
    if !time_zones::is_valid(raw) {
        return Err("Use an allowed IANA time zone name.");
    }
    TimeZone::get(raw).map_err(|_| "Use an allowed IANA time zone name.")
}

/// Resolves a wall clock + time zone + duration into `(start_at, end_at)` instants using `jiff`'s
/// compatible disambiguation (gap shifts forward, overlap picks earlier).
pub fn resolve_timed(
    dt: DateTime,
    tz: &TimeZone,
    duration_minutes: i64,
) -> Result<(Timestamp, Timestamp), &'static str> {
    let start = dt
        .to_zoned(tz.clone())
        .map_err(|_| "Could not resolve startLocal in timeZone.")?
        .timestamp();
    let end = start + SignedDuration::from_mins(duration_minutes);
    Ok((start, end))
}

/// Projects an inclusive all-day range `[start_on, end_on]` into `[start_at, end_at)` in `tz`,
/// using compatible disambiguation at midnight.
pub fn project_all_day(
    start_on: Date,
    end_on: Date,
    tz: &TimeZone,
) -> Result<(Timestamp, Timestamp), &'static str> {
    let end_exclusive = end_on
        .tomorrow()
        .map_err(|_| "endOn is out of range for projection.")?;
    let start_at = start_on
        .at(0, 0, 0, 0)
        .to_zoned(tz.clone())
        .map_err(|_| "Could not project startOn in timeZone.")?
        .timestamp();
    let end_at = end_exclusive
        .at(0, 0, 0, 0)
        .to_zoned(tz.clone())
        .map_err(|_| "Could not project endOn in timeZone.")?
        .timestamp();
    Ok((start_at, end_at))
}

/// Computes `sort_at` for an all-day event (`start_on` at `00:00:00Z`).
pub fn all_day_sort_at(start_on: Date) -> Result<Timestamp, &'static str> {
    start_on
        .at(0, 0, 0, 0)
        .to_zoned(TimeZone::UTC)
        .map(|z| z.timestamp())
        .map_err(|_| "startOn is out of range.")
}

/// Resolves a user's effective time zone: `member_tz`, else `org_default_tz`, else `Asia/Jakarta`.
#[must_use]
pub fn effective_time_zone(member_tz: Option<&str>, org_default_tz: Option<&str>) -> TimeZone {
    for candidate in [member_tz, org_default_tz].into_iter().flatten() {
        if let Ok(tz) = resolve_allowlisted_tz(candidate) {
            return tz;
        }
    }
    TimeZone::get(DEFAULT_TIME_ZONE).unwrap_or(TimeZone::UTC)
}

/// Parses an RFC 3339 instant string.
pub fn parse_rfc3339_instant(raw: &str) -> Result<Timestamp, &'static str> {
    // Reject bare dates or strings without a time/offset separator.
    if !raw.contains('T') && !raw.contains('t') {
        return Err("Use an RFC 3339 instant.");
    }
    Timestamp::from_str(raw).map_err(|_| "Use an RFC 3339 instant.")
}

/// Validates `[fromAt, toAt)` with `toAt > fromAt` and `toAt - fromAt <= 93 days`.
/// `from_field` and `to_field` are either `"fromAt"`/`"toAt"` (query) or `"/fromAt"`/`"/toAt"` (body).
pub fn parse_window(
    from_raw: Option<&str>,
    to_raw: Option<&str>,
    from_field: &str,
    to_field: &str,
    errors: &mut Vec<FieldError>,
) -> Option<(Timestamp, Timestamp)> {
    let from_ts = match from_raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            errors.push(FieldError {
                field: from_field.to_owned(),
                code: "required".to_owned(),
                message: "fromAt is required.".to_owned(),
            });
            None
        }
        Some(raw) => match parse_rfc3339_instant(raw) {
            Ok(ts) => Some(ts),
            Err(msg) => {
                errors.push(FieldError {
                    field: from_field.to_owned(),
                    code: "invalid_format".to_owned(),
                    message: msg.to_owned(),
                });
                None
            }
        },
    };

    let to_ts = match to_raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            errors.push(FieldError {
                field: to_field.to_owned(),
                code: "required".to_owned(),
                message: "toAt is required.".to_owned(),
            });
            None
        }
        Some(raw) => match parse_rfc3339_instant(raw) {
            Ok(ts) => Some(ts),
            Err(msg) => {
                errors.push(FieldError {
                    field: to_field.to_owned(),
                    code: "invalid_format".to_owned(),
                    message: msg.to_owned(),
                });
                None
            }
        },
    };

    let (Some(from), Some(to)) = (from_ts, to_ts) else {
        return None;
    };

    if to <= from {
        errors.push(FieldError {
            field: to_field.to_owned(),
            code: "invalid".to_owned(),
            message: "toAt must be after fromAt.".to_owned(),
        });
        return None;
    }

    if to.duration_since(from) > SignedDuration::from_secs(MAX_WINDOW_SECONDS) {
        errors.push(FieldError {
            field: to_field.to_owned(),
            code: "out_of_range".to_owned(),
            message: "The window cannot exceed 93 days.".to_owned(),
        });
        return None;
    }

    Some((from, to))
}

/// Computes the exact `(min_end_on, max_start_on)` inclusive date bounds in `tz` for all-day
/// events that overlap `[from_at, to_at)`. Clamps to `2000-01-01..=2100-01-01` so extreme windows
/// never overflow; returns `None` when no valid all-day event (`2000..=2099`) can overlap.
#[must_use]
pub fn all_day_overlap_date_bounds(
    from_at: Timestamp,
    to_at: Timestamp,
    tz: &TimeZone,
) -> Option<(String, String)> {
    let min_clamp = Date::constant(2000, 1, 1);
    let max_clamp = Date::constant(2100, 1, 1);

    let from_date = from_at
        .to_zoned(tz.clone())
        .date()
        .clamp(min_clamp, max_clamp);
    let to_zoned = to_at.to_zoned(tz.clone());
    let to_date_raw = to_zoned.date();
    let max_start = if to_zoned.time() == Time::MIN {
        to_date_raw.yesterday().unwrap_or(min_clamp)
    } else {
        to_date_raw
    };
    let max_start = max_start.clamp(min_clamp, max_clamp);

    if max_start < from_date {
        return None;
    }
    Some((format_date(from_date), format_date(max_start)))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn dst_gap_and_overlap_use_compatible_disambiguation() {
        let ny = resolve_allowlisted_tz("America/New_York").unwrap();
        let (gap_dt, _) = parse_wall_clock("2026-03-08T02:30:00").unwrap();
        let (gap_start, gap_end) = resolve_timed(gap_dt, &ny, 60).unwrap();
        assert_eq!(format_timestamp_ms(gap_start), "2026-03-08T07:30:00.000Z");
        assert_eq!(format_timestamp_ms(gap_end), "2026-03-08T08:30:00.000Z");

        let (ov_dt, _) = parse_wall_clock("2026-11-01T01:30:00").unwrap();
        let (ov_start, ov_end) = resolve_timed(ov_dt, &ny, 60).unwrap();
        assert_eq!(format_timestamp_ms(ov_start), "2026-11-01T05:30:00.000Z");
        assert_eq!(format_timestamp_ms(ov_end), "2026-11-01T06:30:00.000Z");
    }

    #[test]
    fn all_day_projection_and_window_bounds_match_zone() {
        let jakarta = resolve_allowlisted_tz("Asia/Jakarta").unwrap();
        let d1 = parse_event_date("2026-12-21").unwrap();
        let d2 = parse_event_date("2026-12-23").unwrap();
        let (s, e) = project_all_day(d1, d2, &jakarta).unwrap();
        assert_eq!(format_timestamp_ms(s), "2026-12-20T17:00:00.000Z");
        assert_eq!(format_timestamp_ms(e), "2026-12-23T17:00:00.000Z");

        // Exact midnight end in Jakarta excludes the following day.
        let from = parse_rfc3339_instant("2026-12-14T17:00:00.000Z").unwrap();
        let to = parse_rfc3339_instant("2026-12-15T17:00:00.000Z").unwrap();
        assert_eq!(
            all_day_overlap_date_bounds(from, to, &jakarta),
            Some(("2026-12-15".to_owned(), "2026-12-15".to_owned()))
        );
    }

    #[test]
    fn window_allows_exact_93_days_and_rejects_one_ms_more() {
        let mut ok_err = Vec::new();
        assert!(
            parse_window(
                Some("2026-12-01T00:00:00.000Z"),
                Some("2027-03-04T00:00:00.000Z"),
                "fromAt",
                "toAt",
                &mut ok_err,
            )
            .is_some()
        );
        assert!(ok_err.is_empty());

        let mut bad_err = Vec::new();
        assert!(
            parse_window(
                Some("2026-12-01T00:00:00.000Z"),
                Some("2027-03-04T00:00:00.001Z"),
                "fromAt",
                "toAt",
                &mut bad_err,
            )
            .is_none()
        );
        assert_eq!(bad_err.len(), 1);
        assert_eq!(bad_err.first().map(|e| e.field.as_str()), Some("toAt"));
    }

    #[test]
    fn rejects_years_outside_2000_to_2099() {
        assert!(parse_wall_clock("1999-12-31T09:00:00").is_err());
        assert!(parse_wall_clock("2100-01-01T09:00:00").is_err());
        assert!(parse_event_date("1999-12-31").is_err());
        assert!(parse_event_date("2100-01-01").is_err());
    }
}
