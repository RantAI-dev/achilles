//! RRULE subset parsing, canonicalization, and DST-aware expansion.

mod expand;
mod parse;
mod validate;

use jiff::Timestamp;
use jiff::civil::{Date, DateTime};
use jiff::tz::TimeZone;

pub(crate) use expand::occurrence_at_key;
pub use expand::{expand, next_occurrence_after};
#[cfg(test)]
pub(crate) use expand::{period_count, reset_period_count};
pub use parse::{parse_rule, parse_stored_rule};

/// Start and duration/span of a recurring event series.
#[derive(Debug, Clone)]
pub enum SeriesStart {
    Timed {
        start_local: DateTime,
        tz: TimeZone,
        duration_minutes: i64,
    },
    AllDay {
        start_on: Date,
        end_on: Date,
    },
}

/// Validation error returned when parsing an RRULE string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleError {
    pub code: &'static str,
    pub message: &'static str,
}

impl std::fmt::Display for RuleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RuleError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Freq {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

impl Freq {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Daily => "DAILY",
            Self::Weekly => "WEEKLY",
            Self::Monthly => "MONTHLY",
            Self::Yearly => "YEARLY",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct ByDayItem {
    pub(crate) ordinal: Option<i8>,
    pub(crate) weekday: jiff::civil::Weekday,
}

impl ByDayItem {
    pub(crate) fn format_into(self, out: &mut String) {
        use std::fmt::Write as _;
        if let Some(ord) = self.ordinal {
            let _ = write!(out, "{ord}");
        }
        out.push_str(weekday_to_str(self.weekday));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Until {
    Instant(Timestamp),
    Date(Date),
}

/// Validated recurrence rule in the supported RRULE subset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub(crate) freq: Freq,
    pub(crate) interval: u32,
    pub(crate) by_day: Vec<ByDayItem>,
    pub(crate) by_month_day: Vec<i8>,
    pub(crate) count: Option<u32>,
    pub(crate) until: Option<Until>,
}

impl Rule {
    /// Returns the canonical stored RRULE string.
    #[must_use]
    pub fn canonical(&self) -> String {
        use std::fmt::Write as _;
        let mut out = format!("FREQ={}", self.freq.as_str());
        if self.interval != 1 {
            let _ = write!(out, ";INTERVAL={}", self.interval);
        }
        if !self.by_day.is_empty() {
            out.push_str(";BYDAY=");
            for (idx, item) in self.by_day.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                item.format_into(&mut out);
            }
        }
        if !self.by_month_day.is_empty() {
            out.push_str(";BYMONTHDAY=");
            for (idx, day) in self.by_month_day.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{day}");
            }
        }
        if let Some(count) = self.count {
            let _ = write!(out, ";COUNT={count}");
        }
        if let Some(until) = self.until {
            out.push_str(";UNTIL=");
            match until {
                Until::Instant(ts) => {
                    let dt = ts.to_zoned(TimeZone::UTC).datetime();
                    let _ = write!(
                        out,
                        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
                        dt.year(),
                        dt.month(),
                        dt.day(),
                        dt.hour(),
                        dt.minute(),
                        dt.second()
                    );
                }
                Until::Date(date) => {
                    let _ = write!(
                        out,
                        "{:04}{:02}{:02}",
                        date.year(),
                        date.month(),
                        date.day()
                    );
                }
            }
        }
        out
    }

    /// Returns `true` when the rule is bounded by `COUNT` or `UNTIL`.
    #[must_use]
    pub fn is_bounded(&self) -> bool {
        self.count.is_some() || self.until.is_some()
    }

    /// Returns the `COUNT` limit if present.
    #[must_use]
    pub fn count(&self) -> Option<u32> {
        self.count
    }

    /// Returns a copy of this rule capped before 0-based occurrence index `k`, or `None` if `k == 0`.
    #[must_use]
    pub fn cap_before(&self, start: &SeriesStart, k: usize) -> Option<Rule> {
        if k == 0 {
            return None;
        }
        let mut capped = self.clone();
        if self.count.is_some() {
            let k_u32 = u32::try_from(k).ok()?;
            capped.count = Some(k_u32);
            return Some(capped);
        }
        let prev = expand::nth_occurrence(self, start, k - 1)?;
        capped.until = Some(match prev {
            Occurrence::Timed { start, .. } => Until::Instant(start),
            Occurrence::AllDay { start_on, .. } => Until::Date(start_on),
        });
        Some(capped)
    }
}

/// Expansion query window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Window {
    Instants(Timestamp, Timestamp),
    Dates(Date, Date),
}

/// Single expanded occurrence of a recurring series.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Occurrence {
    Timed {
        start_local: DateTime,
        start: Timestamp,
        end: Timestamp,
    },
    AllDay {
        start_on: Date,
        end_on: Date,
    },
}

impl Occurrence {
    /// Returns the stable `instance_key` for this occurrence (`start` for timed, `start_on` 00:00Z for all-day).
    #[must_use]
    pub fn instance_key(&self) -> Timestamp {
        match self {
            Self::Timed { start, .. } => *start,
            Self::AllDay { start_on, .. } => {
                crate::events::time::all_day_sort_at(*start_on).unwrap_or(Timestamp::UNIX_EPOCH)
            }
        }
    }
}

/// Returns the 0-based occurrence index of `instance_key` in the unwindowed rule expansion.
#[must_use]
pub fn index_of_instance_key(
    rule: &Rule,
    start: &SeriesStart,
    instance_key: Timestamp,
) -> Option<usize> {
    expand::index_of_instance_key(rule, start, instance_key)
}

pub(crate) const fn weekday_to_str(wd: jiff::civil::Weekday) -> &'static str {
    use jiff::civil::Weekday;
    match wd {
        Weekday::Monday => "MO",
        Weekday::Tuesday => "TU",
        Weekday::Wednesday => "WE",
        Weekday::Thursday => "TH",
        Weekday::Friday => "FR",
        Weekday::Saturday => "SA",
        Weekday::Sunday => "SU",
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn timed_start() -> SeriesStart {
        SeriesStart::Timed {
            start_local: "2026-03-02T09:00:00".parse().unwrap(),
            tz: TimeZone::get("Asia/Jakarta").unwrap(),
            duration_minutes: 60,
        }
    }

    fn all_day_start() -> SeriesStart {
        SeriesStart::AllDay {
            start_on: "2026-03-02".parse().unwrap(),
            end_on: "2026-03-03".parse().unwrap(),
        }
    }

    #[test]
    fn is_bounded_and_count_reflect_rule_limits() {
        let start = timed_start();

        let unbounded = parse_rule("FREQ=DAILY", &start, false).unwrap();
        assert!(!unbounded.is_bounded());
        assert_eq!(unbounded.count(), None);

        let counted = parse_rule("FREQ=DAILY;COUNT=12", &start, false).unwrap();
        assert!(counted.is_bounded());
        assert_eq!(counted.count(), Some(12));

        let until = parse_rule("FREQ=DAILY;UNTIL=20260310T020000Z", &start, false).unwrap();
        assert!(until.is_bounded());
        assert_eq!(until.count(), None);
    }

    #[test]
    fn instance_key_for_timed_and_all_day() {
        let timed = Occurrence::Timed {
            start_local: "2026-03-02T09:00:00".parse().unwrap(),
            start: "2026-03-02T02:00:00Z".parse().unwrap(),
            end: "2026-03-02T03:00:00Z".parse().unwrap(),
        };
        assert_eq!(
            timed.instance_key(),
            "2026-03-02T02:00:00Z".parse::<Timestamp>().unwrap()
        );

        let all_day = Occurrence::AllDay {
            start_on: "2026-03-02".parse().unwrap(),
            end_on: "2026-03-03".parse().unwrap(),
        };
        assert_eq!(
            all_day.instance_key(),
            "2026-03-02T00:00:00Z".parse::<Timestamp>().unwrap()
        );
    }

    #[test]
    fn index_of_instance_key_and_cap_before_work_for_both_kinds() {
        let start = timed_start();
        let rule = parse_rule("FREQ=DAILY;COUNT=5", &start, false).unwrap();
        let key: Timestamp = "2026-03-04T02:00:00Z".parse().unwrap();
        assert_eq!(index_of_instance_key(&rule, &start, key), Some(2));
        assert_eq!(
            index_of_instance_key(&rule, &start, "2026-03-04T03:00:00Z".parse().unwrap()),
            None
        );

        let capped = rule.cap_before(&start, 2).unwrap();
        assert_eq!(capped.canonical(), "FREQ=DAILY;COUNT=2");
        assert!(rule.cap_before(&start, 0).is_none());

        let ad_start = all_day_start();
        let ad_rule = parse_rule("FREQ=WEEKLY", &ad_start, false).unwrap();
        let ad_key: Timestamp = "2026-03-16T00:00:00Z".parse().unwrap();
        assert_eq!(index_of_instance_key(&ad_rule, &ad_start, ad_key), Some(2));
        let ad_capped = ad_rule.cap_before(&ad_start, 2).unwrap();
        assert_eq!(ad_capped.canonical(), "FREQ=WEEKLY;UNTIL=20260309");
    }

    #[test]
    fn stored_mode_skips_five_year_and_500_count_limits_but_keeps_room_and_start_rules() {
        let start = timed_start();
        assert_eq!(
            parse_rule("FREQ=DAILY;COUNT=501", &start, false)
                .unwrap_err()
                .code,
            "out_of_range"
        );
        let stored_count = parse_stored_rule("FREQ=DAILY;COUNT=501", &start, false).unwrap();
        assert_eq!(stored_count.count(), Some(501));

        assert_eq!(
            parse_rule("FREQ=YEARLY;UNTIL=20400302T020000Z", &start, false)
                .unwrap_err()
                .code,
            "out_of_range"
        );
        let stored_until =
            parse_stored_rule("FREQ=YEARLY;UNTIL=20400302T020000Z", &start, false).unwrap();
        assert_eq!(
            stored_until.canonical(),
            "FREQ=YEARLY;UNTIL=20400302T020000Z"
        );

        // Room and start rules still apply in stored mode.
        assert_eq!(
            parse_stored_rule("FREQ=DAILY;COUNT=366", &start, true)
                .unwrap_err()
                .code,
            "out_of_range"
        );
        assert_eq!(
            parse_stored_rule("FREQ=WEEKLY;BYDAY=TU", &start, false)
                .unwrap_err()
                .code,
            "start_not_in_rule"
        );
    }

    #[test]
    fn canonical_sorts_byday_ordinals_and_bymonthday_with_minus_one_last() {
        // 2026-03-02 is the 1st Monday of March 2026.
        let start = timed_start();
        let byday = parse_rule(
            "FREQ=MONTHLY;BYDAY=-1MO,2MO,1MO,-5MO;COUNT=4",
            &start,
            false,
        )
        .unwrap();
        assert_eq!(
            byday.canonical(),
            "FREQ=MONTHLY;BYDAY=1MO,2MO,-5MO,-1MO;COUNT=4"
        );

        let mday = parse_rule("FREQ=MONTHLY;BYMONTHDAY=-1,15,2;COUNT=4", &start, false).unwrap();
        assert_eq!(mday.canonical(), "FREQ=MONTHLY;BYMONTHDAY=2,15,-1;COUNT=4");
    }

    #[test]
    fn all_day_window_mismatched_window_and_2099_stop() {
        let ad_start = all_day_start();
        let rule = parse_rule("FREQ=DAILY", &ad_start, false).unwrap();

        // Multi-day all-day event (2 days span: [02..03], [03..04], [04..05]) overlapping [04..04].
        let occs = expand(
            &rule,
            &ad_start,
            Some(&Window::Dates(
                "2026-03-04".parse().unwrap(),
                "2026-03-04".parse().unwrap(),
            )),
        );
        assert_eq!(
            occs,
            vec![
                Occurrence::AllDay {
                    start_on: "2026-03-03".parse().unwrap(),
                    end_on: "2026-03-04".parse().unwrap(),
                },
                Occurrence::AllDay {
                    start_on: "2026-03-04".parse().unwrap(),
                    end_on: "2026-03-05".parse().unwrap(),
                },
            ]
        );

        // Mismatched window returns empty.
        let wrong_window = Window::Instants(
            "2026-03-01T00:00:00Z".parse().unwrap(),
            "2026-03-10T00:00:00Z".parse().unwrap(),
        );
        assert!(expand(&rule, &ad_start, Some(&wrong_window)).is_empty());

        // All-day stops when end_on > 2099-12-31.
        let late_start = SeriesStart::AllDay {
            start_on: "2099-12-30".parse().unwrap(),
            end_on: "2099-12-31".parse().unwrap(),
        };
        let late_rule = parse_rule("FREQ=DAILY;COUNT=5", &late_start, false).unwrap();
        let late_occs = expand(&late_rule, &late_start, None);
        assert_eq!(late_occs.len(), 1);
    }

    #[test]
    fn dateline_skip_is_dropped_and_not_counted() {
        let start = SeriesStart::Timed {
            start_local: "2011-12-29T09:00:00".parse().unwrap(),
            tz: TimeZone::get("Pacific/Apia").unwrap(),
            duration_minutes: 60,
        };
        let rule = parse_rule("FREQ=DAILY;COUNT=3", &start, false).unwrap();
        let occs = expand(&rule, &start, None);
        let keys: Vec<Timestamp> = occs.iter().map(Occurrence::instance_key).collect();
        // 2011-12-30 shifts forward by the 24h dateline gap to 2011-12-30T19:00:00Z;
        // 2011-12-31 resolves to that same instant and is dropped without counting.
        assert_eq!(
            keys,
            vec![
                "2011-12-29T19:00:00Z".parse::<Timestamp>().unwrap(),
                "2011-12-30T19:00:00Z".parse::<Timestamp>().unwrap(),
                "2011-12-31T19:00:00Z".parse::<Timestamp>().unwrap(),
            ]
        );
    }
}
