use jiff::civil::{Date, Weekday};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp, ToSpan as _};

use super::{Freq, Occurrence, Rule, SeriesStart, Until, Window};
use crate::events::time::{project_all_day, resolve_timed};

const MAX_EXPAND_DATE: Date = Date::constant(2099, 12, 31);

// Test-only count of expansion periods visited, so tests can assert on the
// algorithm's shape (one pass, no restart per index) instead of wall-clock time.
#[cfg(test)]
thread_local! {
    static PERIOD_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn reset_period_count() {
    PERIOD_COUNT.with(|c| c.set(0));
}

#[cfg(test)]
pub(crate) fn period_count() -> usize {
    PERIOD_COUNT.with(|c| c.get())
}

/// Expands `rule` from `start`, optionally filtered to `window`.
///
/// Returns an empty `Vec` when `window` is `None` and the rule is unbounded.
#[must_use]
pub fn expand(rule: &Rule, start: &SeriesStart, window: Option<&Window>) -> Vec<Occurrence> {
    if window.is_none() && !rule.is_bounded() {
        return Vec::new();
    }
    let mut out = Vec::new();
    expand_with(rule, start, window, |_, occ| {
        out.push(occ);
        true
    });
    out
}

pub(crate) fn nth_occurrence(
    rule: &Rule,
    start: &SeriesStart,
    target_idx: usize,
) -> Option<Occurrence> {
    let mut found = None;
    expand_with(rule, start, None, |idx, occ| {
        if idx == target_idx {
            found = Some(occ);
            return false;
        }
        true
    });
    found
}

pub(crate) fn index_of_instance_key(
    rule: &Rule,
    start: &SeriesStart,
    instance_key: Timestamp,
) -> Option<usize> {
    let mut found = None;
    expand_with(rule, start, None, |idx, occ| {
        let key = occ.instance_key();
        if key == instance_key {
            found = Some(idx);
            return false;
        }
        key < instance_key
    });
    found
}

/// Returns the first non-replaced occurrence of `(rule, start)` whose start instant is strictly
/// after `after`, using `all_day_tz` to project all-day dates to midnight.
pub fn next_occurrence_after<F>(
    rule: &Rule,
    start: &SeriesStart,
    after: Timestamp,
    all_day_tz: &TimeZone,
    mut is_replaced: F,
) -> Option<Occurrence>
where
    F: FnMut(Timestamp) -> bool,
{
    let earliest_ts = after - SignedDuration::from_hours(48);
    let earliest_date = match start {
        SeriesStart::Timed { tz, .. } => earliest_ts.to_zoned(tz.clone()).date(),
        SeriesStart::AllDay { .. } => earliest_ts.to_zoned(all_day_tz.clone()).date(),
    };
    let mut found = None;
    expand_with_skip(rule, start, None, Some(earliest_date), |_, occ| {
        let start_ts = match &occ {
            Occurrence::Timed { start, .. } => *start,
            Occurrence::AllDay { start_on, end_on } => {
                let Ok((s, _)) = project_all_day(*start_on, *end_on, all_day_tz) else {
                    return true;
                };
                s
            }
        };
        if start_ts > after && !is_replaced(occ.instance_key()) {
            found = Some(occ);
            return false;
        }
        true
    });
    found
}

pub(crate) fn occurrence_at_key(
    rule: &Rule,
    start: &SeriesStart,
    instance_key: Timestamp,
) -> Option<Occurrence> {
    let earliest_ts = instance_key - SignedDuration::from_hours(48);
    let earliest_date = match start {
        SeriesStart::Timed { tz, .. } => earliest_ts.to_zoned(tz.clone()).date(),
        SeriesStart::AllDay { .. } => earliest_ts.to_zoned(TimeZone::UTC).date(),
    };
    let mut found = None;
    expand_with_skip(rule, start, None, Some(earliest_date), |_, occ| {
        let key = occ.instance_key();
        if key == instance_key {
            found = Some(occ);
            return false;
        }
        key < instance_key
    });
    found
}

fn expand_with<F>(rule: &Rule, start: &SeriesStart, window: Option<&Window>, on_occurrence: F)
where
    F: FnMut(usize, Occurrence) -> bool,
{
    expand_with_skip(rule, start, window, None, on_occurrence);
}

fn expand_with_skip<F>(
    rule: &Rule,
    start: &SeriesStart,
    window: Option<&Window>,
    skip_to_date_override: Option<Date>,
    mut on_occurrence: F,
) where
    F: FnMut(usize, Occurrence) -> bool,
{
    let dtstart_date = match start {
        SeriesStart::Timed { start_local, .. } => start_local.date(),
        SeriesStart::AllDay { start_on, .. } => *start_on,
    };

    // Determine window bounds & early-skip / early-stop dates.
    let (skip_to_date, stop_after_date) = match (start, window) {
        (
            SeriesStart::Timed {
                tz,
                duration_minutes,
                ..
            },
            Some(Window::Instants(from_at, to_at)),
        ) => {
            if to_at <= from_at {
                return;
            }
            let earliest_ts = *from_at
                - SignedDuration::from_mins(*duration_minutes)
                - SignedDuration::from_hours(48);
            let earliest_date = earliest_ts.to_zoned(tz.clone()).date();
            let stop_date = to_at
                .to_zoned(tz.clone())
                .date()
                .checked_add(3.days())
                .unwrap_or(MAX_EXPAND_DATE);
            (Some(earliest_date), Some(stop_date))
        }
        (SeriesStart::AllDay { start_on, end_on }, Some(Window::Dates(from_on, to_on))) => {
            if to_on < from_on {
                return;
            }
            let span_days = end_on
                .since(*start_on)
                .map_or(0, |s| i64::from(s.get_days()))
                .max(0);
            let earliest_date = from_on.checked_sub(span_days.days()).unwrap_or(*from_on);
            (Some(earliest_date), Some(*to_on))
        }
        (_, Some(_)) => {
            // Mismatched Window variant for SeriesStart kind.
            return;
        }
        (_, None) => (skip_to_date_override, None),
    };

    let mut period: i64 = match (rule.count, skip_to_date) {
        (None, Some(earliest_date)) => {
            initial_period(rule.freq, rule.interval, dtstart_date, earliest_date)
        }
        _ => 0,
    };

    let mut seen_count: u32 = 0;
    let mut prev_timed_start: Option<Timestamp> = None;
    let mut candidates = Vec::with_capacity(8);

    loop {
        candidates.clear();
        if !fill_period_candidates(rule, dtstart_date, period, &mut candidates) {
            break;
        }
        period += 1;
        #[cfg(test)]
        PERIOD_COUNT.with(|c| c.set(c.get() + 1));

        for &date in &candidates {
            if date < dtstart_date {
                continue;
            }
            if let Some(stop_d) = stop_after_date
                && date > stop_d
            {
                return;
            }

            match start {
                SeriesStart::Timed {
                    start_local,
                    tz,
                    duration_minutes,
                } => {
                    if date > MAX_EXPAND_DATE {
                        return;
                    }
                    let occ_local = date.at(
                        start_local.hour(),
                        start_local.minute(),
                        start_local.second(),
                        start_local.subsec_nanosecond(),
                    );
                    let Ok((occ_start, occ_end)) = resolve_timed(occ_local, tz, *duration_minutes)
                    else {
                        continue;
                    };
                    // Drop dateline-skipped occurrences whose instant does not advance.
                    if let Some(prev) = prev_timed_start
                        && occ_start <= prev
                    {
                        continue;
                    }
                    prev_timed_start = Some(occ_start);

                    if let Some(Until::Instant(until_ts)) = rule.until
                        && occ_start > until_ts
                    {
                        return;
                    }
                    if let Some(max_count) = rule.count
                        && seen_count >= max_count
                    {
                        return;
                    }

                    let idx = seen_count as usize;
                    seen_count += 1;

                    let in_window = match window {
                        Some(Window::Instants(from_at, to_at)) => {
                            occ_start < *to_at && occ_end > *from_at
                        }
                        None => true,
                        _ => false,
                    };
                    if in_window
                        && !on_occurrence(
                            idx,
                            Occurrence::Timed {
                                start_local: occ_local,
                                start: occ_start,
                                end: occ_end,
                            },
                        )
                    {
                        return;
                    }

                    if let Some(max_count) = rule.count
                        && seen_count >= max_count
                    {
                        return;
                    }
                }
                SeriesStart::AllDay { start_on, end_on } => {
                    let span_days = end_on
                        .since(*start_on)
                        .map_or(0, |s| i64::from(s.get_days()))
                        .max(0);
                    let Ok(occ_end_on) = date.checked_add(span_days.days()) else {
                        return;
                    };
                    if occ_end_on > MAX_EXPAND_DATE {
                        return;
                    }
                    if let Some(Until::Date(until_date)) = rule.until
                        && date > until_date
                    {
                        return;
                    }
                    if let Some(max_count) = rule.count
                        && seen_count >= max_count
                    {
                        return;
                    }

                    let idx = seen_count as usize;
                    seen_count += 1;

                    let in_window = match window {
                        Some(Window::Dates(from_on, to_on)) => {
                            occ_end_on >= *from_on && date <= *to_on
                        }
                        None => true,
                        _ => false,
                    };
                    if in_window
                        && !on_occurrence(
                            idx,
                            Occurrence::AllDay {
                                start_on: date,
                                end_on: occ_end_on,
                            },
                        )
                    {
                        return;
                    }

                    if let Some(max_count) = rule.count
                        && seen_count >= max_count
                    {
                        return;
                    }
                }
            }
        }
    }
}

fn initial_period(freq: Freq, interval: u32, dtstart: Date, earliest: Date) -> i64 {
    if earliest <= dtstart {
        return 0;
    }
    let iv = i64::from(interval);
    match freq {
        Freq::Daily => {
            let days = earliest
                .since(dtstart)
                .map_or(0, |s| i64::from(s.get_days()));
            (days / iv).max(0)
        }
        Freq::Weekly => {
            let mon_offset = i64::from(dtstart.weekday().to_monday_zero_offset());
            let Ok(week0_monday) = dtstart.checked_sub(mon_offset.days()) else {
                return 0;
            };
            let days = earliest
                .since(week0_monday)
                .map_or(0, |s| i64::from(s.get_days()));
            (days / (iv * 7)).max(0)
        }
        Freq::Monthly => {
            let months = (i64::from(earliest.year()) - i64::from(dtstart.year())) * 12
                + (i64::from(earliest.month()) - i64::from(dtstart.month()));
            (months / iv).max(0)
        }
        Freq::Yearly => {
            let years = i64::from(earliest.year()) - i64::from(dtstart.year());
            (years / iv).max(0)
        }
    }
}

fn fill_period_candidates(rule: &Rule, dtstart: Date, period: i64, out: &mut Vec<Date>) -> bool {
    let iv = i64::from(rule.interval);
    match rule.freq {
        Freq::Daily => {
            let Some(days) = period.checked_mul(iv) else {
                return false;
            };
            let Ok(date) = dtstart.checked_add(days.days()) else {
                return false;
            };
            if date.year() > MAX_EXPAND_DATE.year() {
                return false;
            }
            out.push(date);
            true
        }
        Freq::Weekly => {
            let mon_offset = i64::from(dtstart.weekday().to_monday_zero_offset());
            let Ok(week0_monday) = dtstart.checked_sub(mon_offset.days()) else {
                return false;
            };
            let Some(days) = period.checked_mul(iv).and_then(|n| n.checked_mul(7)) else {
                return false;
            };
            let Ok(monday) = week0_monday.checked_add(days.days()) else {
                return false;
            };
            if monday.year() > MAX_EXPAND_DATE.year() {
                return false;
            }
            if rule.by_day.is_empty() {
                let wd_offset = i64::from(dtstart.weekday().to_monday_zero_offset());
                if let Ok(d) = monday.checked_add(wd_offset.days()) {
                    out.push(d);
                }
            } else {
                for item in &rule.by_day {
                    let wd_offset = i64::from(item.weekday.to_monday_zero_offset());
                    if let Ok(d) = monday.checked_add(wd_offset.days()) {
                        out.push(d);
                    }
                }
                out.sort_unstable();
                out.dedup();
            }
            true
        }
        Freq::Monthly => {
            let Some(month_offset) = period.checked_mul(iv) else {
                return false;
            };
            let base_months = i64::from(dtstart.year()) * 12 + i64::from(dtstart.month() - 1);
            let total_months = base_months + month_offset;
            let Ok(year) = i16::try_from(total_months.div_euclid(12)) else {
                return false;
            };
            if year > MAX_EXPAND_DATE.year() {
                return false;
            }
            let Ok(month) = i8::try_from(total_months.rem_euclid(12) + 1) else {
                return false;
            };
            let Ok(first) = Date::new(year, month, 1) else {
                return false;
            };
            let dim = first.days_in_month();

            if !rule.by_day.is_empty() {
                for item in &rule.by_day {
                    if let Some(ord) = item.ordinal
                        && let Some(d) = nth_weekday_in_month(year, month, ord, item.weekday)
                    {
                        out.push(d);
                    }
                }
                out.sort_unstable();
                out.dedup();
            } else if !rule.by_month_day.is_empty() {
                for &mday in &rule.by_month_day {
                    let day = if mday == -1 { dim } else { mday };
                    if (1..=dim).contains(&day)
                        && let Ok(d) = Date::new(year, month, day)
                    {
                        out.push(d);
                    }
                }
                out.sort_unstable();
                out.dedup();
            } else if dtstart.day() <= dim
                && let Ok(d) = Date::new(year, month, dtstart.day())
            {
                out.push(d);
            }
            true
        }
        Freq::Yearly => {
            let Some(year_offset) = period.checked_mul(iv) else {
                return false;
            };
            let Ok(year) = i32::from(dtstart.year())
                .checked_add(i32::try_from(year_offset).unwrap_or(i32::MAX))
                .ok_or(())
                .and_then(|y| i16::try_from(y).map_err(|_| ()))
            else {
                return false;
            };
            if year > MAX_EXPAND_DATE.year() {
                return false;
            }
            if let Ok(d) = Date::new(year, dtstart.month(), dtstart.day()) {
                out.push(d);
            }
            true
        }
    }
}

pub(crate) fn nth_weekday_in_month(
    year: i16,
    month: i8,
    ordinal: i8,
    weekday: Weekday,
) -> Option<Date> {
    let first = Date::new(year, month, 1).ok()?;
    let dim = first.days_in_month();
    if ordinal > 0 {
        let offset = (weekday.to_monday_zero_offset() - first.weekday().to_monday_zero_offset())
            .rem_euclid(7);
        let day = 1 + offset + (ordinal - 1) * 7;
        if day <= dim {
            Date::new(year, month, day).ok()
        } else {
            None
        }
    } else if ordinal < 0 {
        let last = Date::new(year, month, dim).ok()?;
        let offset = (last.weekday().to_monday_zero_offset() - weekday.to_monday_zero_offset())
            .rem_euclid(7);
        let day = dim - offset - (-ordinal - 1) * 7;
        if day >= 1 {
            Date::new(year, month, day).ok()
        } else {
            None
        }
    } else {
        None
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::collections::HashSet;

    use super::*;
    use crate::events::rrule::parse_rule;

    #[test]
    fn next_occurrence_after_skips_replaced_and_jumps_unbounded_series() {
        let tz = TimeZone::get("UTC").unwrap();
        let start = SeriesStart::Timed {
            start_local: "2000-01-01T09:00:00".parse().unwrap(),
            tz: tz.clone(),
            duration_minutes: 30,
        };
        let rule = parse_rule("FREQ=DAILY", &start, false).unwrap();
        let after: Timestamp = "2099-06-15T09:00:00Z".parse().unwrap();
        let skip_first: Timestamp = "2099-06-16T09:00:00Z".parse().unwrap();
        let replaced = HashSet::from([skip_first]);

        reset_period_count();
        let next = next_occurrence_after(&rule, &start, after, &tz, |k| replaced.contains(&k))
            .expect("unbounded rule must yield an occurrence in 2099");
        // The jump lands near `after` (48 h slack), so only the few periods
        // from the jump to the answer are visited, not 36k from year 2000.
        assert!(
            period_count() <= 8,
            "initial_period should jump without scanning from 2000 (visited {} periods)",
            period_count()
        );
        assert_eq!(
            next.instance_key(),
            "2099-06-17T09:00:00Z".parse::<Timestamp>().unwrap()
        );
    }

    #[test]
    fn next_occurrence_after_respects_all_day_zone_and_count() {
        let tz = TimeZone::get("Asia/Jakarta").unwrap();
        let start = SeriesStart::AllDay {
            start_on: "2027-01-10".parse().unwrap(),
            end_on: "2027-01-10".parse().unwrap(),
        };
        let rule = parse_rule("FREQ=DAILY;COUNT=2", &start, false).unwrap();
        // 2027-01-10 00:00 Asia/Jakarta is 2027-01-09T17:00:00Z.
        // At 2027-01-09T17:00:00Z, 2027-01-10 is not strictly after `after`, so 2027-01-11 is next.
        let after: Timestamp = "2027-01-09T17:00:00Z".parse().unwrap();
        let next = next_occurrence_after(&rule, &start, after, &tz, |_| false).unwrap();
        assert_eq!(
            next.instance_key(),
            "2027-01-11T00:00:00Z".parse::<Timestamp>().unwrap()
        );

        let past_end: Timestamp = "2027-01-10T17:00:00Z".parse().unwrap();
        assert!(next_occurrence_after(&rule, &start, past_end, &tz, |_| false).is_none());
    }
}
