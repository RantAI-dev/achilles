//! Strict `YYYY-MM-DD` calendar date parsing backed by `jiff::civil::Date`.

use jiff::civil::Date;

/// Parses a `YYYY-MM-DD` date: exactly 10 ASCII bytes, year `0001..=9999`, and a real calendar
/// day (`2027-02-30` is rejected).
pub fn parse_date(raw: &str) -> Result<Date, &'static str> {
    let bytes = raw.as_bytes();
    if bytes.len() != 10 {
        return Err("Use YYYY-MM-DD.");
    }
    let Some(b'-') = bytes.get(4) else {
        return Err("Use YYYY-MM-DD.");
    };
    let Some(b'-') = bytes.get(7) else {
        return Err("Use YYYY-MM-DD.");
    };
    let year_str = raw.get(0..4).ok_or("Use YYYY-MM-DD.")?;
    let month_str = raw.get(5..7).ok_or("Use YYYY-MM-DD.")?;
    let day_str = raw.get(8..10).ok_or("Use YYYY-MM-DD.")?;
    if !year_str.bytes().all(|b| b.is_ascii_digit())
        || !month_str.bytes().all(|b| b.is_ascii_digit())
        || !day_str.bytes().all(|b| b.is_ascii_digit())
    {
        return Err("Use YYYY-MM-DD.");
    }
    let year: i16 = year_str.parse().map_err(|_| "Use YYYY-MM-DD.")?;
    let month: i8 = month_str.parse().map_err(|_| "Use YYYY-MM-DD.")?;
    let day: i8 = day_str.parse().map_err(|_| "Use YYYY-MM-DD.")?;
    if !(1..=9999).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err("Use a valid calendar date in YYYY-MM-DD.");
    }
    Date::new(year, month, day).map_err(|_| "Use a valid calendar date in YYYY-MM-DD.")
}

/// Formats a `jiff::civil::Date` as `YYYY-MM-DD`.
#[must_use]
pub fn format_date(date: Date) -> String {
    format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn accepts_valid_dates_including_leap_day() {
        for valid in ["0001-01-01", "2024-02-29", "2026-12-25", "9999-12-31"] {
            let parsed = parse_date(valid).unwrap();
            assert_eq!(format_date(parsed), valid);
        }
    }

    #[test]
    fn rejects_malformed_and_nonexistent_dates() {
        for bad in [
            "",
            "2026-12-25T10:00:00",
            "20261225",
            "+002026-01-01",
            "0000-01-01",
            "2027-02-29",
            "2027-02-30",
            "2027-13-01",
            "2027-00-10",
            "2027-01-00",
            "2027-5-01",
            "27-01-01",
            " 2027-01-01",
            "2027-01-01 ",
        ] {
            assert!(parse_date(bad).is_err(), "expected rejection for {bad:?}");
        }
    }
}
