use std::collections::HashSet;

use jiff::civil::{Date, DateTime, Weekday};
use jiff::tz::TimeZone;

use super::validate::{start_matches_rule, validate_room_rules, validate_until_range};
use super::{ByDayItem, Freq, Rule, RuleError, SeriesStart, Until};

const MAX_RULE_LEN: usize = 500;
const MAX_INTERVAL: u32 = 100;
const MAX_INPUT_COUNT: u32 = 500;

const fn err(code: &'static str, message: &'static str) -> RuleError {
    RuleError { code, message }
}

/// Parses and validates a client-supplied RRULE string against `start` and `has_room`.
pub fn parse_rule(raw: &str, start: &SeriesStart, has_room: bool) -> Result<Rule, RuleError> {
    parse_with_mode(raw, start, has_room, false)
}

/// Parses and validates a stored RRULE string, skipping input-only `+5 years` and `COUNT <= 500` caps.
pub fn parse_stored_rule(
    raw: &str,
    start: &SeriesStart,
    has_room: bool,
) -> Result<Rule, RuleError> {
    parse_with_mode(raw, start, has_room, true)
}

fn parse_with_mode(
    raw: &str,
    start: &SeriesStart,
    has_room: bool,
    stored: bool,
) -> Result<Rule, RuleError> {
    if raw.is_empty() || raw.len() > MAX_RULE_LEN {
        return Err(err(
            "invalid_format",
            "RRULE must be between 1 and 500 characters.",
        ));
    }
    if !raw.is_ascii()
        || raw
            .bytes()
            .any(|b| b.is_ascii_lowercase() || b.is_ascii_whitespace() || b == b'+')
        || raw.starts_with("RRULE:")
    {
        return Err(err(
            "invalid_format",
            "RRULE must be uppercase ASCII without spaces, '+' signs, or RRULE: prefix.",
        ));
    }

    let mut seen_keys = HashSet::new();
    let mut raw_freq: Option<&str> = None;
    let mut raw_interval: Option<&str> = None;
    let mut raw_byday: Option<&str> = None;
    let mut raw_bymonthday: Option<&str> = None;
    let mut raw_count: Option<&str> = None;
    let mut raw_until: Option<&str> = None;
    let mut has_unsupported_key = false;

    for part in raw.split(';') {
        if part.is_empty() {
            return Err(err("invalid_format", "RRULE contains an empty part."));
        }
        let Some((key, val)) = part.split_once('=') else {
            return Err(err("invalid_format", "Each RRULE part must be KEY=VALUE."));
        };
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_uppercase()) {
            return Err(err(
                "invalid_format",
                "RRULE keys must be uppercase ASCII letters.",
            ));
        }
        if val.is_empty()
            || val.contains('=')
            || !val
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b',' || b == b'-')
        {
            return Err(err("invalid_format", "RRULE value has invalid characters."));
        }
        if !seen_keys.insert(key) {
            return Err(err("invalid_format", "RRULE contains a duplicate key."));
        }
        match key {
            "FREQ" => raw_freq = Some(val),
            "INTERVAL" => raw_interval = Some(val),
            "BYDAY" => raw_byday = Some(val),
            "BYMONTHDAY" => raw_bymonthday = Some(val),
            "COUNT" => raw_count = Some(val),
            "UNTIL" => raw_until = Some(val),
            _ => has_unsupported_key = true,
        }
    }

    let freq_str = raw_freq.ok_or_else(|| err("invalid_format", "FREQ is required."))?;
    if !freq_str.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err(err(
            "invalid_format",
            "FREQ must contain uppercase letters only.",
        ));
    }
    if raw_count.is_some() && raw_until.is_some() {
        return Err(err(
            "invalid_format",
            "COUNT and UNTIL cannot both be specified.",
        ));
    }

    // Pass 1: validate syntax of all known keys before reporting `unsupported` or `out_of_range`.
    let interval_val = raw_interval.map(parse_unsigned_int).transpose()?;
    let count_val = raw_count.map(parse_unsigned_int).transpose()?;
    let until_val = raw_until
        .map(|s| parse_until_syntax(s, start))
        .transpose()?;
    let by_day_raw = raw_byday.map(parse_byday_syntax).transpose()?;
    let by_month_day_raw = raw_bymonthday.map(parse_bymonthday_syntax).transpose()?;

    // Pass 2: unsupported keys, FREQ values, or BY-part combinations.
    if has_unsupported_key {
        return Err(err(
            "unsupported",
            "RRULE contains an unsupported property.",
        ));
    }
    let freq = match freq_str {
        "DAILY" => Freq::Daily,
        "WEEKLY" => Freq::Weekly,
        "MONTHLY" => Freq::Monthly,
        "YEARLY" => Freq::Yearly,
        _ => return Err(err("unsupported", "Unsupported FREQ value.")),
    };

    match freq {
        Freq::Daily | Freq::Yearly => {
            if by_day_raw.is_some() || by_month_day_raw.is_some() {
                return Err(err(
                    "unsupported",
                    "DAILY and YEARLY rules do not support BYDAY or BYMONTHDAY.",
                ));
            }
        }
        Freq::Weekly => {
            if by_month_day_raw.is_some() {
                return Err(err(
                    "unsupported",
                    "WEEKLY rules do not support BYMONTHDAY.",
                ));
            }
            if let Some(items) = &by_day_raw
                && items.iter().any(|(ord, _)| ord.is_some())
            {
                return Err(err(
                    "unsupported",
                    "WEEKLY BYDAY entries must not have ordinals.",
                ));
            }
        }
        Freq::Monthly => {
            if by_day_raw.is_some() && by_month_day_raw.is_some() {
                return Err(err(
                    "unsupported",
                    "MONTHLY rules cannot combine BYDAY and BYMONTHDAY.",
                ));
            }
            if let Some(items) = &by_day_raw
                && items.iter().any(|(ord, _)| ord.is_none())
            {
                return Err(err(
                    "unsupported",
                    "MONTHLY BYDAY entries must include an ordinal.",
                ));
            }
        }
    }

    // Pass 3: numeric bounds and UNTIL range.
    let interval = match interval_val {
        None => 1,
        Some(Some(n)) if (1..=MAX_INTERVAL).contains(&n) => n,
        Some(_) => {
            return Err(err("out_of_range", "INTERVAL must be between 1 and 100."));
        }
    };

    let count = match count_val {
        None => None,
        Some(Some(n)) if n >= 1 && (stored || n <= MAX_INPUT_COUNT) => Some(n),
        Some(_) => {
            return Err(err("out_of_range", "COUNT is out of range."));
        }
    };

    let by_day = match by_day_raw {
        None => Vec::new(),
        Some(items) => {
            let mut out = Vec::with_capacity(items.len());
            for (ord_opt, weekday) in items {
                let ordinal = match ord_opt {
                    None => None,
                    Some(Some(o)) if (-5..=-1).contains(&o) || (1..=5).contains(&o) => {
                        Some(o as i8)
                    }
                    Some(_) => {
                        return Err(err(
                            "out_of_range",
                            "BYDAY ordinal must be in 1..=5 or -5..=-1.",
                        ));
                    }
                };
                out.push(ByDayItem { ordinal, weekday });
            }
            out.sort_by_key(|item| {
                let ord_key = match item.ordinal {
                    None => (0u8, 0i8),
                    Some(o) if o > 0 => (1, o),
                    Some(o) => (2, o),
                };
                (item.weekday.to_monday_zero_offset(), ord_key)
            });
            out
        }
    };

    let by_month_day = match by_month_day_raw {
        None => Vec::new(),
        Some(days) => {
            let mut out = Vec::with_capacity(days.len());
            for d_opt in days {
                match d_opt {
                    Some(d) if (1..=31).contains(&d) || d == -1 => out.push(d as i8),
                    _ => {
                        return Err(err(
                            "out_of_range",
                            "BYMONTHDAY values must be 1..=31 or -1.",
                        ));
                    }
                }
            }
            out.sort_by_key(|&d| if d == -1 { (1u8, 0i8) } else { (0, d) });
            out
        }
    };

    if let Some(until) = until_val {
        validate_until_range(until, start, stored)?;
    }

    let rule = Rule {
        freq,
        interval,
        by_day,
        by_month_day,
        count,
        until: until_val,
    };

    // Pass 4: DTSTART must itself be an occurrence of the rule.
    if !start_matches_rule(&rule, start) {
        return Err(err(
            "start_not_in_rule",
            "DTSTART must match the recurrence rule.",
        ));
    }

    // Pass 5: room series rules.
    if has_room {
        validate_room_rules(&rule, start)?;
    }

    Ok(rule)
}

/// Parses a non-negative integer without `+` or leading zeros.
/// Returns `Ok(Some(n))` if it fits in `u32`, `Ok(None)` if well-formed but overflows `u32`.
fn parse_unsigned_int(s: &str) -> Result<Option<u32>, RuleError> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(err("invalid_format", "Expected an unsigned integer."));
    }
    if s.len() > 1 && s.starts_with('0') {
        return Err(err("invalid_format", "Leading zeros are not allowed."));
    }
    Ok(s.parse::<u32>().ok())
}

/// Parses a signed integer without `+`, leading zeros, or `-0`.
/// Returns `Ok(Some(n))` if it fits in `i32`, `Ok(None)` if well-formed but overflows `i32`.
fn parse_signed_int(s: &str) -> Result<Option<i32>, RuleError> {
    let (neg, digits) = match s.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, s),
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(err("invalid_format", "Expected an integer."));
    }
    if digits.len() > 1 && digits.starts_with('0') {
        return Err(err("invalid_format", "Leading zeros are not allowed."));
    }
    if neg && digits == "0" {
        return Err(err("invalid_format", "Negative zero is not allowed."));
    }
    Ok(s.parse::<i32>().ok())
}

fn parse_weekday(s: &str) -> Result<Weekday, RuleError> {
    match s {
        "MO" => Ok(Weekday::Monday),
        "TU" => Ok(Weekday::Tuesday),
        "WE" => Ok(Weekday::Wednesday),
        "TH" => Ok(Weekday::Thursday),
        "FR" => Ok(Weekday::Friday),
        "SA" => Ok(Weekday::Saturday),
        "SU" => Ok(Weekday::Sunday),
        _ => Err(err("invalid_format", "Unknown weekday code.")),
    }
}

type ParsedByDay = Vec<(Option<Option<i32>>, Weekday)>;

fn parse_byday_syntax(s: &str) -> Result<ParsedByDay, RuleError> {
    let mut out = Vec::new();
    let mut seen: HashSet<(Option<Option<i32>>, Weekday)> = HashSet::new();
    for item in s.split(',') {
        if item.len() < 2 {
            return Err(err("invalid_format", "Invalid BYDAY entry."));
        }
        let split_idx = item.len() - 2;
        let (ord_str, wd_str) = item
            .split_at_checked(split_idx)
            .ok_or_else(|| err("invalid_format", "Invalid BYDAY entry."))?;
        let weekday = parse_weekday(wd_str)?;
        let ordinal = if ord_str.is_empty() {
            None
        } else {
            Some(parse_signed_int(ord_str)?)
        };
        if !seen.insert((ordinal, weekday)) {
            return Err(err("invalid_format", "Duplicate BYDAY entry."));
        }
        out.push((ordinal, weekday));
    }
    Ok(out)
}

fn parse_bymonthday_syntax(s: &str) -> Result<Vec<Option<i32>>, RuleError> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in s.split(',') {
        let val = parse_signed_int(item)?;
        if !seen.insert(val) {
            return Err(err("invalid_format", "Duplicate BYMONTHDAY entry."));
        }
        out.push(val);
    }
    Ok(out)
}

fn parse_ascii_digits<T: std::str::FromStr>(s: &str) -> Result<T, RuleError> {
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(err("invalid_format", "Invalid UNTIL format."));
    }
    s.parse::<T>()
        .map_err(|_| err("invalid_format", "Invalid UNTIL format."))
}

fn parse_until_syntax(s: &str, start: &SeriesStart) -> Result<Until, RuleError> {
    let bytes = s.as_bytes();
    match start {
        SeriesStart::Timed { .. } => {
            if bytes.len() != 16 || bytes.get(8) != Some(&b'T') || bytes.get(15) != Some(&b'Z') {
                return Err(err(
                    "invalid_format",
                    "Timed UNTIL must use YYYYMMDDTHHMMSSZ.",
                ));
            }
            let year: i16 = parse_ascii_digits(s.get(0..4).unwrap_or(""))?;
            let month: i8 = parse_ascii_digits(s.get(4..6).unwrap_or(""))?;
            let day: i8 = parse_ascii_digits(s.get(6..8).unwrap_or(""))?;
            let hour: i8 = parse_ascii_digits(s.get(9..11).unwrap_or(""))?;
            let minute: i8 = parse_ascii_digits(s.get(11..13).unwrap_or(""))?;
            let second: i8 = parse_ascii_digits(s.get(13..15).unwrap_or(""))?;
            let dt = DateTime::new(year, month, day, hour, minute, second, 0)
                .map_err(|_| err("invalid_format", "UNTIL is not a valid date/time."))?;
            let ts = dt
                .to_zoned(TimeZone::UTC)
                .map_err(|_| err("invalid_format", "UNTIL is not a valid UTC instant."))?
                .timestamp();
            Ok(Until::Instant(ts))
        }
        SeriesStart::AllDay { .. } => {
            if bytes.len() != 8 {
                return Err(err("invalid_format", "All-day UNTIL must use YYYYMMDD."));
            }
            let year: i16 = parse_ascii_digits(s.get(0..4).unwrap_or(""))?;
            let month: i8 = parse_ascii_digits(s.get(4..6).unwrap_or(""))?;
            let day: i8 = parse_ascii_digits(s.get(6..8).unwrap_or(""))?;
            let date = Date::new(year, month, day)
                .map_err(|_| err("invalid_format", "UNTIL is not a valid date."))?;
            Ok(Until::Date(date))
        }
    }
}
