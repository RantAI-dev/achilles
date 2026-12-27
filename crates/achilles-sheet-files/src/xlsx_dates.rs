//! The days a cell of the type `d` or of a calendar from 1904 stands for.

/// The days from 1899-12-30 to 1904-01-01.
pub(crate) const DAYS_1904: f64 = 1_462.0;

/// The serial number of an ISO date, time or both, in the calendar of the workbook, `None` for
/// what is none. A time with an offset is none: a sheet has no time zone.
pub(crate) fn serial(value: &str, date1904: bool) -> Option<f64> {
    let value = value.strip_suffix('Z').unwrap_or(value);
    let (date, time) = match value.split_once('T') {
        Some((date, time)) => (Some(date), Some(time)),
        None if value.contains(':') => (None, Some(value)),
        None => (Some(value), None),
    };
    let digits = |text: &str| {
        let plain = text.bytes().all(|b| b.is_ascii_digit());
        plain.then(|| text.parse::<i64>().ok()).flatten()
    };
    let mut serial = 0.0;
    if let Some(date) = date {
        let mut parts = date.splitn(3, '-').map(digits);
        let (year, month, day) = (parts.next()??, parts.next()??, parts.next()??);
        if !(1899..=9_999).contains(&year) || !(1..=12).contains(&month) || day < 1 {
            return None;
        }
        let days = days_from_1899(year, month, day);
        let (after_year, after) = if month == 12 {
            (year + 1, 1)
        } else {
            (year, month + 1)
        };
        // Neither the 31st of February nor a day before the first one a sheet counts.
        if days >= days_from_1899(after_year, after, 1) || days < 0 {
            return None;
        }
        serial = days as f64;
        if date1904 {
            serial -= DAYS_1904;
        }
    }
    if let Some(time) = time {
        let mut parts = time.split(':');
        let (hour, minute) = (digits(parts.next()?)?, digits(parts.next()?)?);
        let second = match parts.next() {
            Some(text) if text.bytes().all(|b| b.is_ascii_digit() || b == b'.') => {
                text.parse::<f64>().ok()?
            }
            Some(_) => return None,
            None => 0.0,
        };
        if parts.next().is_some() || hour > 23 || minute > 59 || second >= 60.0 {
            return None;
        }
        // Added up first: one division keeps 08:30 the same number a date format gives.
        serial += ((hour * 3_600 + minute * 60) as f64 + second) / 86_400.0;
    }
    Some(serial)
}

/// Days since 1899-12-30, the day 0 of a sheet, by the civil calendar.
fn days_from_1899(year: i64, month: i64, day: i64) -> i64 {
    // Counted from March, so the leap day is the last of its year.
    let year = if month <= 2 { year - 1 } else { year };
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = year * 365 + year.div_euclid(4) - year.div_euclid(100) + year.div_euclid(400);
    days + of_year - 693_899
}
