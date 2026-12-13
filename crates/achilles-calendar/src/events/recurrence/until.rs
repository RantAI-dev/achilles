//! UNTIL adjustment for a series edit that moves the start without sending a new rule: the
//! last day of the series stays the same calendar day.

use jiff::civil::{Date, DateTime};
use jiff::tz::TimeZone;

use crate::events::rrule::{Occurrence, Rule, RuleError, SeriesStart, Until};
use crate::events::time::resolve_timed;

const fn err(code: &'static str, message: &'static str) -> RuleError {
    RuleError { code, message }
}

type TimeOfDay = (i8, i8, i8, i32);

fn time_of_day(dt: &DateTime) -> TimeOfDay {
    (dt.hour(), dt.minute(), dt.second(), dt.subsec_nanosecond())
}

fn same_zone(a: &TimeZone, b: &TimeZone) -> bool {
    match (a.iana_name(), b.iana_name()) {
        (Some(x), Some(y)) => x == y,
        _ => a == b,
    }
}

fn same_instant(old: &SeriesStart, new: &SeriesStart) -> bool {
    let (
        SeriesStart::Timed {
            start_local: old_local,
            tz: old_tz,
            duration_minutes: old_dur,
        },
        SeriesStart::Timed {
            start_local: new_local,
            tz: new_tz,
            duration_minutes: new_dur,
        },
    ) = (old, new)
    else {
        return false;
    };
    match (
        resolve_timed(*old_local, old_tz, *old_dur),
        resolve_timed(*new_local, new_tz, *new_dur),
    ) {
        (Ok((old_start, _)), Ok((new_start, _))) => old_start == new_start,
        _ => false,
    }
}

/// Whether the stored UNTIL must stay byte for byte: both starts all-day, or both timed with
/// the same zone and time of day (only the date moved, or nothing moved).
fn until_unchanged(old: &SeriesStart, new: &SeriesStart) -> bool {
    match (old, new) {
        (SeriesStart::AllDay { .. }, SeriesStart::AllDay { .. }) => true,
        (
            SeriesStart::Timed {
                start_local: old_local,
                tz: old_tz,
                ..
            },
            SeriesStart::Timed {
                start_local: new_local,
                tz: new_tz,
                ..
            },
        ) => same_zone(old_tz, new_tz) && time_of_day(old_local) == time_of_day(new_local),
        _ => false,
    }
}

/// Day shift to apply to the last day when both starts name the same instant in different zones:
/// moving the last day with the start date preserves the last occurrence across DST differences.
fn zone_day_shift(old: &SeriesStart, new: &SeriesStart) -> Result<jiff::Span, RuleError> {
    let (
        SeriesStart::Timed {
            start_local: old_local,
            tz: old_tz,
            ..
        },
        SeriesStart::Timed {
            start_local: new_local,
            tz: new_tz,
            ..
        },
    ) = (old, new)
    else {
        return Ok(jiff::Span::new());
    };
    if same_zone(old_tz, new_tz) || !same_instant(old, new) {
        return Ok(jiff::Span::new());
    }
    old_local
        .date()
        .until(new_local.date())
        .map_err(|_| err("out_of_range", "UNTIL is out of range."))
}

/// The last calendar day of the stored series. A timed UNTIL instant is read in the old
/// start's zone: its wall date, or the day before when its wall time is before the old
/// start's time of day (the instant then falls before the last occurrence's time).
fn last_day(until: Until, old_start: &SeriesStart) -> Result<Date, RuleError> {
    match (until, old_start) {
        (
            Until::Instant(ts),
            SeriesStart::Timed {
                start_local, tz, ..
            },
        ) => {
            let wall = ts.to_zoned(tz.clone()).datetime();
            if time_of_day(&wall) >= time_of_day(start_local) {
                Ok(wall.date())
            } else {
                wall.date()
                    .yesterday()
                    .map_err(|_| err("out_of_range", "UNTIL is out of range."))
            }
        }
        (Until::Date(date), SeriesStart::AllDay { .. }) => Ok(date),
        _ => Err(err(
            "invalid_format",
            "UNTIL format does not match event kind.",
        )),
    }
}

/// Returns `rule` with UNTIL recomputed so the last day is unchanged when the start moves
/// from `old_start` to `new_start`. Rules without UNTIL, and the unchanged cases in
/// `until_unchanged`, come back as they are.
pub(super) fn adjust_until(
    rule: &Rule,
    old_start: &SeriesStart,
    new_start: &SeriesStart,
) -> Result<Rule, RuleError> {
    let Some(until) = rule.until else {
        return Ok(rule.clone());
    };
    if until_unchanged(old_start, new_start) {
        return Ok(rule.clone());
    }
    let shift = zone_day_shift(old_start, new_start)?;
    let last = last_day(until, old_start)?
        .checked_add(shift)
        .map_err(|_| err("out_of_range", "UNTIL is out of range."))?;
    let mut adjusted = rule.clone();
    adjusted.until = Some(match new_start {
        SeriesStart::Timed {
            start_local,
            tz,
            duration_minutes,
        } => {
            let local = last.at(
                start_local.hour(),
                start_local.minute(),
                start_local.second(),
                start_local.subsec_nanosecond(),
            );
            let (ts, _) = resolve_timed(local, tz, *duration_minutes)
                .map_err(|_| err("out_of_range", "UNTIL is out of range."))?;
            Until::Instant(ts)
        }
        SeriesStart::AllDay { .. } => Until::Date(last),
    });
    Ok(adjusted)
}

/// The start the stored rule belongs to for a `following` split: the opened occurrence's date
/// with the master's time of day, zone and length. A master and its own occurrence always share
/// a kind, so any other pairing returns the master's start unchanged.
pub(super) fn series_start_at_occurrence(
    master_start: &SeriesStart,
    occ: &Occurrence,
) -> SeriesStart {
    match (master_start, occ) {
        (
            SeriesStart::Timed {
                start_local: master_local,
                tz,
                duration_minutes,
            },
            Occurrence::Timed {
                start_local: occ_local,
                ..
            },
        ) => SeriesStart::Timed {
            start_local: occ_local.date().at(
                master_local.hour(),
                master_local.minute(),
                master_local.second(),
                master_local.subsec_nanosecond(),
            ),
            tz: tz.clone(),
            duration_minutes: *duration_minutes,
        },
        (
            SeriesStart::AllDay { .. },
            Occurrence::AllDay {
                start_on, end_on, ..
            },
        ) => SeriesStart::AllDay {
            start_on: *start_on,
            end_on: *end_on,
        },
        _ => master_start.clone(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use jiff::tz::TimeZone;

    use crate::events::rrule::{expand, parse_stored_rule};
    use crate::events::time::format_timestamp_ms;

    use super::*;

    fn timed(local: &str, zone: &str) -> SeriesStart {
        SeriesStart::Timed {
            start_local: local.parse().unwrap(),
            tz: TimeZone::get(zone).unwrap(),
            duration_minutes: 60,
        }
    }

    fn all_day(on: &str) -> SeriesStart {
        let date: Date = on.parse().unwrap();
        SeriesStart::AllDay {
            start_on: date,
            end_on: date,
        }
    }

    fn stored(raw: &str, old: &SeriesStart) -> Rule {
        parse_stored_rule(raw, old, false).unwrap()
    }

    fn adjust(rule: &Rule, old: &SeriesStart, new: &SeriesStart) -> Rule {
        super::adjust_until(rule, old, new).unwrap()
    }

    fn keys(rule: &Rule, start: &SeriesStart) -> Vec<String> {
        expand(rule, start, None)
            .iter()
            .map(|occ| format_timestamp_ms(occ.instance_key()))
            .collect()
    }

    const WEEKLY_A: &str = "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z";

    #[test]
    fn row_a_later_time_keeps_the_last_monday() {
        let old = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let new = timed("2027-01-04T15:00:00", "Asia/Jakarta");
        let rule = adjust(&stored(WEEKLY_A, &old), &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z"
        );
        let got = keys(&rule, &new);
        assert_eq!(got.len(), 4);
        assert_eq!(got.last().unwrap(), "2027-01-25T08:00:00.000Z");
    }

    #[test]
    fn row_b_earlier_time_keeps_the_last_monday() {
        let old = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let new = timed("2027-01-04T08:00:00", "Asia/Jakarta");
        let rule = adjust(&stored(WEEKLY_A, &old), &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T010000Z"
        );
        assert_eq!(keys(&rule, &new).len(), 4);
    }

    #[test]
    fn row_c_following_from_the_second_monday_keeps_the_last_monday() {
        // For following, the old start is the opened occurrence's date at the master's time.
        let old = timed("2027-01-11T10:00:00", "Asia/Jakarta");
        let new = timed("2027-01-11T15:00:00", "Asia/Jakarta");
        let rule = adjust(&stored(WEEKLY_A, &old), &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z"
        );
        assert_eq!(keys(&rule, &new).len(), 3);
    }

    #[test]
    fn row_d_timed_to_all_day_keeps_the_last_monday_as_a_date() {
        let old = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let new = all_day("2027-01-04");
        let rule = adjust(&stored(WEEKLY_A, &old), &old, &new);
        assert_eq!(rule.canonical(), "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125");
        assert_eq!(keys(&rule, &new).len(), 4);
    }

    #[test]
    fn row_e_all_day_to_timed_keeps_the_last_monday() {
        let old = all_day("2027-01-04");
        let new = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let rule = stored("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z"
        );
        assert_eq!(keys(&rule, &new).len(), 4);
    }

    #[test]
    fn row_f_until_before_the_old_time_means_the_day_before_is_the_last_day() {
        let old = timed("2027-01-04T12:00:00", "Asia/Jakarta");
        let new = timed("2027-01-04T09:00:00", "Asia/Jakarta");
        let rule = stored("FREQ=DAILY;UNTIL=20270125T030000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(rule.canonical(), "FREQ=DAILY;UNTIL=20270124T020000Z");
        let got = keys(&rule, &new);
        assert_eq!(got.len(), 21);
        assert_eq!(got.last().unwrap(), "2027-01-24T02:00:00.000Z");
    }

    #[test]
    fn row_g_new_york_later_time_keeps_the_last_monday() {
        let old = timed("2027-01-04T21:00:00", "America/New_York");
        let new = timed("2027-01-04T22:00:00", "America/New_York");
        let rule = stored("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270126T020000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270126T030000Z"
        );
        assert_eq!(keys(&rule, &new).len(), 4);
    }

    #[test]
    fn row_h_title_only_keeps_until_byte_for_byte() {
        let old = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let rule = stored(WEEKLY_A, &old);
        assert_eq!(adjust(&rule, &old, &old).canonical(), WEEKLY_A);
        assert_eq!(keys(&rule, &old).len(), 4);
    }

    #[test]
    fn row_i_same_zone_and_time_after_a_date_move_keeps_until_byte_for_byte() {
        let old = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let new = timed("2027-01-05T10:00:00", "Asia/Jakarta");
        let rule = stored("FREQ=DAILY;UNTIL=20270125T030000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(rule.canonical(), "FREQ=DAILY;UNTIL=20270125T030000Z");
        assert_eq!(keys(&rule, &new).len(), 21);
    }

    #[test]
    fn row_j_same_instant_in_another_zone_keeps_until_byte_for_byte() {
        let old = timed("2027-01-04T21:00:00", "America/New_York");
        let new = timed("2027-01-05T09:00:00", "Asia/Jakarta");
        let rule = stored("FREQ=DAILY;UNTIL=20270126T020000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(rule.canonical(), "FREQ=DAILY;UNTIL=20270126T020000Z");
        assert_eq!(keys(&rule, &new).len(), 22);
    }

    #[test]
    fn row_k_following_from_the_last_monday_keeps_that_monday() {
        let old = timed("2027-01-25T10:00:00", "Asia/Jakarta");
        let new = timed("2027-01-25T15:00:00", "Asia/Jakarta");
        let rule = adjust(&stored(WEEKLY_A, &old), &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z"
        );
        let got = keys(&rule, &new);
        assert_eq!(got.len(), 1);
        assert_eq!(got.first().unwrap(), "2027-01-25T08:00:00.000Z");
    }

    #[test]
    fn row_l_following_to_all_day_keeps_the_last_monday_as_a_date() {
        let old = timed("2027-01-11T10:00:00", "Asia/Jakarta");
        let new = all_day("2027-01-11");
        let rule = adjust(&stored(WEEKLY_A, &old), &old, &new);
        assert_eq!(rule.canonical(), "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125");
        assert_eq!(keys(&rule, &new).len(), 3);
    }

    #[test]
    fn a_last_day_at_a_skipped_wall_time_keeps_its_occurrence() {
        // 2027-03-14 is the US spring-forward day: 02:30 does not exist in New York and
        // resolves forward to 03:30 EDT, exactly where expansion puts that occurrence.
        let old = timed("2027-03-07T10:00:00", "America/New_York");
        let new = timed("2027-03-07T02:30:00", "America/New_York");
        let rule = stored("FREQ=WEEKLY;BYDAY=SU;UNTIL=20270314T140000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=SU;UNTIL=20270314T073000Z"
        );
        let got = keys(&rule, &new);
        assert_eq!(got.len(), 2);
        assert_eq!(got.last().unwrap(), "2027-03-14T07:30:00.000Z");
    }

    #[test]
    fn rules_without_until_and_all_day_date_moves_keep_until_byte_for_byte() {
        let old = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let new = timed("2027-01-04T15:00:00", "Asia/Jakarta");
        let counted = stored("FREQ=WEEKLY;BYDAY=MO;COUNT=4", &old);
        assert_eq!(
            adjust(&counted, &old, &new).canonical(),
            "FREQ=WEEKLY;BYDAY=MO;COUNT=4"
        );
        let unbounded = stored("FREQ=WEEKLY;BYDAY=MO", &old);
        assert_eq!(
            adjust(&unbounded, &old, &new).canonical(),
            "FREQ=WEEKLY;BYDAY=MO"
        );
        let ad_old = all_day("2027-01-04");
        let ad_new = all_day("2027-01-05");
        let ad_daily = stored("FREQ=DAILY;UNTIL=20270125", &ad_old);
        assert_eq!(
            adjust(&ad_daily, &ad_old, &ad_new).canonical(),
            "FREQ=DAILY;UNTIL=20270125"
        );
    }

    #[test]
    fn a_new_start_after_the_last_day_gives_an_until_before_dtstart() {
        let old = timed("2027-01-04T10:00:00", "Asia/Jakarta");
        let new = timed("2027-01-26T15:00:00", "Asia/Jakarta");
        let rule = adjust(&stored(WEEKLY_A, &old), &old, &new);
        let err = parse_stored_rule(&rule.canonical(), &new, false).unwrap_err();
        assert_eq!(err.code, "out_of_range");
        assert_eq!(err.message, "UNTIL cannot be earlier than DTSTART.");
    }

    #[test]
    fn row_n_same_instant_in_same_zone_across_dst_gap_is_a_time_change() {
        let old = timed("2027-03-14T02:30:00", "America/New_York");
        let new = timed("2027-03-14T03:30:00", "America/New_York");
        let rule = stored("FREQ=WEEKLY;BYDAY=SU;UNTIL=20270321T063000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=SU;UNTIL=20270321T073000Z"
        );
        let got = keys(&rule, &new);
        assert_eq!(
            got,
            vec![
                "2027-03-14T07:30:00.000Z".to_owned(),
                "2027-03-21T07:30:00.000Z".to_owned(),
            ]
        );
    }

    #[test]
    fn row_o_same_instant_in_another_zone_keeps_the_last_monday_across_dst() {
        let old = timed("2027-03-01T09:00:00", "America/New_York");
        let new = timed("2027-03-01T14:00:00", "UTC");
        let rule = stored("FREQ=WEEKLY;BYDAY=MO;UNTIL=20270329T130000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(
            rule.canonical(),
            "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270329T140000Z"
        );
        let got = keys(&rule, &new);
        assert_eq!(got.len(), 5);
        assert_eq!(got.last().unwrap(), "2027-03-29T14:00:00.000Z");
    }

    #[test]
    fn row_p_same_instant_in_another_zone_shifts_the_last_day_with_the_start_date() {
        let old = timed("2027-03-01T19:30:00", "America/New_York");
        let new = timed("2027-03-02T00:30:00", "UTC");
        let rule = stored("FREQ=DAILY;UNTIL=20270329T233000Z", &old);
        let rule = adjust(&rule, &old, &new);
        assert_eq!(rule.canonical(), "FREQ=DAILY;UNTIL=20270330T003000Z");
        let got = keys(&rule, &new);
        assert_eq!(got.len(), 29);
        assert_eq!(got.last().unwrap(), "2027-03-30T00:30:00.000Z");
    }
}
