use super::expand::{expand, nth_weekday_in_month};
use super::{Freq, Occurrence, Rule, RuleError, SeriesStart, Until};
use crate::events::time::resolve_timed;
use jiff::civil::Date;

const MAX_ROOM_OCCURRENCES: usize = 365;

const fn err(code: &'static str, message: &'static str) -> RuleError {
    RuleError { code, message }
}

fn add_years_clamped_date(date: Date, years: i16) -> Option<Date> {
    let target_year = date.year().checked_add(years)?;
    let mut day = date.day();
    if date.month() == 2 && day == 29 {
        let feb = Date::new(target_year, 2, 1).ok()?;
        day = day.min(feb.days_in_month());
    }
    Date::new(target_year, date.month(), day).ok()
}

fn add_months_clamped_date(date: Date, months: i32) -> Option<Date> {
    let total_months = i32::from(date.year()) * 12 + i32::from(date.month() - 1) + months;
    let target_year = i16::try_from(total_months.div_euclid(12)).ok()?;
    let target_month = i8::try_from(total_months.rem_euclid(12) + 1).ok()?;
    let first = Date::new(target_year, target_month, 1).ok()?;
    let day = date.day().min(first.days_in_month());
    Date::new(target_year, target_month, day).ok()
}

pub(super) fn validate_until_range(
    until: Until,
    start: &SeriesStart,
    stored: bool,
) -> Result<(), RuleError> {
    match (until, start) {
        (
            Until::Instant(until_ts),
            SeriesStart::Timed {
                start_local,
                tz,
                duration_minutes,
            },
        ) => {
            let (dtstart_ts, _) = resolve_timed(*start_local, tz, *duration_minutes)
                .map_err(|_| err("out_of_range", "DTSTART could not be resolved in timeZone."))?;
            if until_ts < dtstart_ts {
                return Err(err("out_of_range", "UNTIL cannot be earlier than DTSTART."));
            }
            if !stored {
                let max_date = add_years_clamped_date(start_local.date(), 5)
                    .ok_or_else(|| err("out_of_range", "DTSTART + 5 years is out of range."))?;
                let max_local = max_date.at(
                    start_local.hour(),
                    start_local.minute(),
                    start_local.second(),
                    start_local.subsec_nanosecond(),
                );
                let (max_ts, _) = resolve_timed(max_local, tz, *duration_minutes)
                    .map_err(|_| err("out_of_range", "DTSTART + 5 years could not be resolved."))?;
                if until_ts > max_ts {
                    return Err(err(
                        "out_of_range",
                        "UNTIL cannot be more than 5 years after DTSTART.",
                    ));
                }
            }
            Ok(())
        }
        (Until::Date(until_date), SeriesStart::AllDay { start_on, .. }) => {
            if until_date < *start_on {
                return Err(err("out_of_range", "UNTIL cannot be earlier than DTSTART."));
            }
            if !stored {
                let max_date = add_years_clamped_date(*start_on, 5)
                    .ok_or_else(|| err("out_of_range", "DTSTART + 5 years is out of range."))?;
                if until_date > max_date {
                    return Err(err(
                        "out_of_range",
                        "UNTIL cannot be more than 5 years after DTSTART.",
                    ));
                }
            }
            Ok(())
        }
        _ => Err(err(
            "invalid_format",
            "UNTIL format does not match event kind.",
        )),
    }
}

pub(super) fn start_matches_rule(rule: &Rule, start: &SeriesStart) -> bool {
    let start_date = match start {
        SeriesStart::Timed { start_local, .. } => start_local.date(),
        SeriesStart::AllDay { start_on, .. } => *start_on,
    };
    match rule.freq {
        Freq::Daily | Freq::Yearly => true,
        Freq::Weekly => {
            rule.by_day.is_empty()
                || rule
                    .by_day
                    .iter()
                    .any(|item| item.weekday == start_date.weekday())
        }
        Freq::Monthly => {
            if !rule.by_day.is_empty() {
                rule.by_day.iter().any(|item| {
                    item.ordinal.is_some_and(|ord| {
                        nth_weekday_in_month(
                            start_date.year(),
                            start_date.month(),
                            ord,
                            item.weekday,
                        ) == Some(start_date)
                    })
                })
            } else if !rule.by_month_day.is_empty() {
                let dim = start_date.days_in_month();
                rule.by_month_day.iter().any(|&d| {
                    let target = if d == -1 { dim } else { d };
                    target == start_date.day()
                })
            } else {
                true
            }
        }
    }
}

pub(super) fn validate_room_rules(rule: &Rule, start: &SeriesStart) -> Result<(), RuleError> {
    if !rule.is_bounded() {
        return Err(err(
            "room_series_unbounded",
            "A recurring event with a room must have COUNT or UNTIL.",
        ));
    }
    let occurrences = expand(rule, start, None);
    if occurrences.len() > MAX_ROOM_OCCURRENCES {
        return Err(err(
            "out_of_range",
            "A room series cannot exceed 365 occurrences.",
        ));
    }
    if let Some(last) = occurrences.last() {
        match (last, start) {
            (
                Occurrence::Timed {
                    start: last_start, ..
                },
                SeriesStart::Timed {
                    start_local,
                    tz,
                    duration_minutes,
                },
            ) => {
                let max_date = add_months_clamped_date(start_local.date(), 12)
                    .ok_or_else(|| err("out_of_range", "DTSTART + 12 months is out of range."))?;
                let max_local = max_date.at(
                    start_local.hour(),
                    start_local.minute(),
                    start_local.second(),
                    start_local.subsec_nanosecond(),
                );
                let (max_ts, _) =
                    resolve_timed(max_local, tz, *duration_minutes).map_err(|_| {
                        err("out_of_range", "DTSTART + 12 months could not be resolved.")
                    })?;
                if *last_start > max_ts {
                    return Err(err(
                        "out_of_range",
                        "Room series occurrences must start within 12 months of DTSTART.",
                    ));
                }
            }
            (
                Occurrence::AllDay {
                    start_on: last_start_on,
                    ..
                },
                SeriesStart::AllDay { start_on, .. },
            ) => {
                let max_date = add_months_clamped_date(*start_on, 12)
                    .ok_or_else(|| err("out_of_range", "DTSTART + 12 months is out of range."))?;
                if *last_start_on > max_date {
                    return Err(err(
                        "out_of_range",
                        "Room series occurrences must start within 12 months of DTSTART.",
                    ));
                }
            }
            _ => {}
        }
    }

    for pair in occurrences.windows(2) {
        let Some(first) = pair.first() else {
            continue;
        };
        let Some(second) = pair.get(1) else {
            continue;
        };
        let overlaps = match (first, second) {
            (
                Occurrence::Timed { end, .. },
                Occurrence::Timed {
                    start: next_start, ..
                },
            ) => *end > *next_start,
            (
                Occurrence::AllDay { end_on, .. },
                Occurrence::AllDay {
                    start_on: next_start_on,
                    ..
                },
            ) => *end_on >= *next_start_on,
            _ => false,
        };
        if overlaps {
            return Err(err(
                "overlapping_occurrences",
                "Room series occurrences cannot overlap.",
            ));
        }
    }

    Ok(())
}
