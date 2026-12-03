use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Formats `time` as UTC `YYYY-MM-DDTHH:MM:SS.mmmZ`, truncating sub-millisecond precision.
#[must_use]
pub fn format_ts(time: SystemTime) -> String {
    let elapsed = time.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    let total_secs = elapsed.as_secs();
    let millis = elapsed.subsec_millis();

    let days = i64::try_from(total_secs / 86_400).unwrap_or(i64::MAX);
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Formats `epoch_ms` (milliseconds since the Unix epoch) as UTC `YYYY-MM-DDTHH:MM:SS.mmmZ`,
/// clamping pre-epoch values to `1970-01-01T00:00:00.000Z`.
#[must_use]
pub fn format_epoch_ms(epoch_ms: i64) -> String {
    let millis = u64::try_from(epoch_ms).unwrap_or(0);
    format_ts(UNIX_EPOCH + Duration::from_millis(millis))
}

/// Converts days since `1970-01-01` into `(year, month, day)` in the proleptic Gregorian calendar.
// Howard Hinnant's civil-from-days algorithm avoids pulling a datetime crate into core/server.
#[must_use]
pub const fn civil_from_days(days_since_unix_epoch: i64) -> (i64, i64, i64) {
    let z = days_since_unix_epoch.saturating_add(719_468);
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_ts_and_epoch_ms_format_utc_millis() {
        assert_eq!(
            format_ts(UNIX_EPOCH + Duration::from_nanos(999_999)),
            "1970-01-01T00:00:00.000Z"
        );
        assert_eq!(
            format_ts(UNIX_EPOCH - Duration::from_secs(10)),
            "1970-01-01T00:00:00.000Z"
        );
        assert_eq!(
            format_ts(UNIX_EPOCH + Duration::from_secs(4_107_542_400)),
            "2100-03-01T00:00:00.000Z"
        );
        assert_eq!(format_epoch_ms(-5), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_epoch_ms(1_796_292_000_123),
            "2026-12-03T10:00:00.123Z"
        );
    }

    #[test]
    fn civil_from_days_handles_epoch_and_leap_years() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(15_849), (2013, 5, 24));
        assert_eq!(civil_from_days(20_790), (2026, 12, 3));
    }
}
