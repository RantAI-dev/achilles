//! Strict RFC 3339 instant parsing and UTC formatting without external datetime dependencies.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_core::time::civil_from_days;

/// A validated RFC 3339 instant normalized to UTC.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedInstant {
    /// Nanoseconds since `1970-01-01T00:00:00Z`.
    epoch_nanos: i128,
    /// UTC timestamp with 6 fractional digits for PostgreSQL `timestamptz` binds.
    pg_utc: String,
    /// UTC timestamp with 3 fractional digits for JSON wire responses and events.
    wire_utc: String,
}

impl ParsedInstant {
    /// Parses a strict RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS(.frac)?(Z|[+-]HH:MM)`),
    /// rejecting leap second `:60` and out-of-PostgreSQL-range years outside `0001..=9999`.
    #[allow(
        clippy::result_unit_err,
        reason = "unit error signals invalid input at the call site"
    )]
    pub fn parse_rfc3339(raw: &str) -> Result<Self, ()> {
        if !raw.is_ascii() {
            return Err(());
        }
        let b = raw.as_bytes();
        if b.len() < 20
            || b.get(4) != Some(&b'-')
            || b.get(7) != Some(&b'-')
            || !matches!(b.get(10), Some(b'T' | b't'))
            || b.get(13) != Some(&b':')
            || b.get(16) != Some(&b':')
        {
            return Err(());
        }

        let year = parse_digits(b.get(0..4).ok_or(())?)?;
        let month = parse_digits(b.get(5..7).ok_or(())?)?;
        let day = parse_digits(b.get(8..10).ok_or(())?)?;
        let hour = parse_digits(b.get(11..13).ok_or(())?)?;
        let minute = parse_digits(b.get(14..16).ok_or(())?)?;
        let second = parse_digits(b.get(17..19).ok_or(())?)?;

        if year == 0
            || !(1..=12).contains(&month)
            || day < 1
            || day > max_day_in_month(year, month)
            || hour > 23
            || minute > 59
            || second > 59
        {
            return Err(());
        }

        let mut pos = 19;
        let (frac_us, frac_nanos) = if b.get(pos) == Some(&b'.') {
            pos += 1;
            let start = pos;
            while b.get(pos).is_some_and(u8::is_ascii_digit) {
                pos += 1;
            }
            if pos == start {
                return Err(());
            }
            let frac_slice = b.get(start..pos).ok_or(())?;
            (scale_fraction(frac_slice, 6), scale_fraction(frac_slice, 9))
        } else {
            (0, 0)
        };

        let offset_secs: i64 = match b.get(pos) {
            Some(b'Z' | b'z') if pos + 1 == b.len() => 0,
            Some(&sign @ (b'+' | b'-')) if pos + 6 == b.len() && b.get(pos + 3) == Some(&b':') => {
                let off_h = parse_digits(b.get(pos + 1..pos + 3).ok_or(())?)?;
                let off_m = parse_digits(b.get(pos + 4..pos + 6).ok_or(())?)?;
                if off_h > 23 || off_m > 59 {
                    return Err(());
                }
                let total = i64::from(off_h) * 3_600 + i64::from(off_m) * 60;
                if sign == b'-' { -total } else { total }
            }
            _ => return Err(()),
        };

        let days = days_from_civil(i64::from(year), i64::from(month), i64::from(day));
        let utc_secs =
            days * 86_400 + i64::from(hour) * 3_600 + i64::from(minute) * 60 + i64::from(second)
                - offset_secs;

        let utc_days = utc_secs.div_euclid(86_400);
        let secs_of_day = utc_secs.rem_euclid(86_400);
        let (utc_y, utc_mo, utc_d) = civil_from_days(utc_days);
        if !(1..=9999).contains(&utc_y) {
            return Err(());
        }

        let utc_h = secs_of_day / 3_600;
        let utc_mi = (secs_of_day % 3_600) / 60;
        let utc_s = secs_of_day % 60;
        let frac_ms = frac_us / 1_000;

        let pg_utc = format!(
            "{utc_y:04}-{utc_mo:02}-{utc_d:02}T{utc_h:02}:{utc_mi:02}:{utc_s:02}.{frac_us:06}Z"
        );
        let wire_utc = format!(
            "{utc_y:04}-{utc_mo:02}-{utc_d:02}T{utc_h:02}:{utc_mi:02}:{utc_s:02}.{frac_ms:03}Z"
        );
        let epoch_nanos = i128::from(utc_secs) * 1_000_000_000 + i128::from(frac_nanos);

        Ok(Self {
            epoch_nanos,
            pg_utc,
            wire_utc,
        })
    }

    #[must_use]
    pub fn pg_utc(&self) -> &str {
        &self.pg_utc
    }

    #[must_use]
    pub fn wire_utc(&self) -> &str {
        &self.wire_utc
    }

    /// Returns `true` when this instant is strictly after `now`.
    #[must_use]
    pub fn is_after(&self, now: SystemTime) -> bool {
        self.epoch_nanos > system_time_to_epoch_nanos(now)
    }
}

/// Converts a millisecond epoch offset into `SystemTime`, clamping negative timestamps to `UNIX_EPOCH`.
#[must_use]
pub fn system_time_from_epoch_ms(epoch_ms: i64) -> SystemTime {
    let millis = u64::try_from(epoch_ms).unwrap_or(0);
    UNIX_EPOCH + Duration::from_millis(millis)
}

fn system_time_to_epoch_nanos(time: SystemTime) -> i128 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => i128::from(d.as_secs()) * 1_000_000_000 + i128::from(d.subsec_nanos()),
        Err(e) => {
            let d = e.duration();
            -(i128::from(d.as_secs()) * 1_000_000_000 + i128::from(d.subsec_nanos()))
        }
    }
}

/// Converts `(year, month, day)` in the proleptic Gregorian calendar to days since `1970-01-01`.
#[must_use]
const fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[must_use]
pub(crate) const fn max_day_in_month(year: u32, month: u32) -> u32 {
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

#[allow(
    clippy::result_unit_err,
    reason = "unit error signals invalid input at the call site"
)]
pub(crate) fn parse_digits(slice: &[u8]) -> Result<u32, ()> {
    let mut value = 0_u32;
    for &b in slice {
        if !b.is_ascii_digit() {
            return Err(());
        }
        value = value * 10 + u32::from(b - b'0');
    }
    Ok(value)
}

fn scale_fraction(digits: &[u8], target_places: usize) -> u32 {
    let mut value = 0_u32;
    for i in 0..target_places {
        let d = digits.get(i).map_or(0, |&b| u32::from(b - b'0'));
        value = value * 10 + d;
    }
    value
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_rfc3339_instants_and_normalizes_offsets() {
        let z = ParsedInstant::parse_rfc3339("2026-12-04T07:30:00.123Z").unwrap();
        assert_eq!(z.pg_utc(), "2026-12-04T07:30:00.123000Z");
        assert_eq!(z.wire_utc(), "2026-12-04T07:30:00.123Z");

        let offset = ParsedInstant::parse_rfc3339("2026-12-04t14:30:00.123456+07:00").unwrap();
        assert_eq!(offset.pg_utc(), "2026-12-04T07:30:00.123456Z");
        assert_eq!(offset.wire_utc(), "2026-12-04T07:30:00.123Z");

        let no_frac = ParsedInstant::parse_rfc3339("2026-01-01T00:00:00-02:30").unwrap();
        assert_eq!(no_frac.pg_utc(), "2026-01-01T02:30:00.000000Z");
        assert_eq!(no_frac.wire_utc(), "2026-01-01T02:30:00.000Z");
    }

    #[test]
    fn rejects_malformed_or_out_of_range_instants() {
        for bad in [
            "",
            "yesterday",
            "2026-12-04",
            "2026-12-04 07:30:00Z",
            "2026-12-04T07:30:00",
            "2026-12-04T07:30:00.",
            "2026-13-01T00:00:00Z",
            "2025-02-29T00:00:00Z",
            "0000-01-01T00:00:00Z",
            "0001-01-01T00:00:00+01:00",
            "2026-12-04T24:00:00Z",
            "2026-12-04T07:30:60Z",
            "2026-12-04T07:30:00+24:00",
        ] {
            assert!(ParsedInstant::parse_rfc3339(bad).is_err(), "for {bad:?}");
        }
    }

    #[test]
    fn is_after_checks_against_system_time() {
        let future = ParsedInstant::parse_rfc3339("2099-01-01T00:00:00.000Z").unwrap();
        let past = ParsedInstant::parse_rfc3339("2000-01-01T00:00:00.000Z").unwrap();
        let now = SystemTime::now();
        assert!(future.is_after(now));
        assert!(!past.is_after(now));
    }
}
