#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
//! Which superseded versions the retention rule deletes (plan items T1 to T5): every version for 24
//! hours, the newest of each UTC day for 30 days, the newest of each ISO week up to 90 days. No
//! database and no clock. Written before the build; do not edit to make a test pass.

use std::collections::{BTreeMap, BTreeSet};

use achilles_crdt::{Retention, SupersededVersion, expired_versions};
use uuid::Uuid;

const SECOND: i64 = 1_000_000;
const HOUR: i64 = 3_600 * SECOND;
const DAY: i64 = 24 * HOUR;

/// 2024-01-01, a Monday, in days since the Unix epoch.
const MONDAY: i64 = 19_723;

/// `now` in most tests: the Friday 200 days after [`MONDAY`], at 15:00 UTC.
const TODAY: i64 = MONDAY + 200;
const NOW: i64 = TODAY * DAY + 15 * HOUR;

fn version(id: u128, at: i64) -> SupersededVersion {
    SupersededVersion {
        id: Uuid::from_u128(id),
        superseded_at_micros: at,
    }
}

/// Which of the versions superseded at `times` stay, by position.
fn kept(times: &[i64], now: i64, rule: &Retention) -> Vec<usize> {
    let versions: Vec<_> = times
        .iter()
        .zip(0_u128..)
        .map(|(at, id)| version(id, *at))
        .collect();
    let gone: BTreeSet<Uuid> = expired_versions(&versions, now, rule).into_iter().collect();
    (0..times.len())
        .filter(|at| !gone.contains(&versions.get(*at).unwrap().id))
        .collect()
}

fn kept_by_default(times: &[i64]) -> Vec<usize> {
    kept(times, NOW, &Retention::default())
}

#[test]
fn the_default_is_24_hours_30_days_and_90_days() {
    let rule = Retention::default();
    assert_eq!(
        (
            rule.keep_all_hours,
            rule.keep_daily_days,
            rule.keep_weekly_days
        ),
        (24, 30, 90)
    );
}

#[test]
fn every_version_stays_for_24_hours_to_the_microsecond() {
    // All of one UTC day, 24 hours ago: the last two share it with a newer one.
    let edge = NOW - DAY;
    assert_eq!(kept_by_default(&[edge + 1, edge + 2, NOW]), [0, 1, 2]);
    assert_eq!(kept_by_default(&[edge - 1, edge, edge + 1]), [1, 2]);
    assert_eq!(kept_by_default(&[edge - 2, edge - 1]), [1]);
}

#[test]
fn a_version_superseded_after_now_stays() {
    // Another transaction may have a later clock than the one that decides.
    assert_eq!(kept_by_default(&[NOW + SECOND, NOW + DAY]), [0, 1]);
}

#[test]
fn the_newest_of_each_utc_day_stays_for_30_days() {
    let day = (TODAY - 10) * DAY;
    assert_eq!(
        kept_by_default(&[day - 1, day, day + 5 * HOUR, day + DAY - 1, day + DAY]),
        [0, 3, 4]
    );
}

#[test]
fn a_day_that_is_not_past_24_hours_as_a_whole_keeps_its_newest_so_far() {
    let yesterday = (TODAY - 1) * DAY;
    // 14:00 and 14:30 are older than 24 hours, 16:00 is not.
    assert_eq!(
        kept_by_default(&[
            yesterday + 14 * HOUR,
            yesterday + 14 * HOUR + HOUR / 2,
            yesterday + 16 * HOUR
        ]),
        [1, 2]
    );
}

#[test]
fn the_day_rule_holds_for_the_whole_utc_day_30_days_ago() {
    let day = (TODAY - 30) * DAY;
    // Midnight 30 days ago is 30 days and 15 hours old and still judged by its day. The day before
    // belongs to the same week and gives way to nothing newer in the week window.
    assert_eq!(kept_by_default(&[day - 1, day, day + 1]), [0, 2]);
}

#[test]
fn the_newest_of_each_iso_week_stays_from_day_31_to_day_90() {
    // A Monday 60 to 66 days ago.
    let monday = (TODAY - 60 - (TODAY - 60 - MONDAY) % 7) * DAY;
    let sunday = monday + 6 * DAY;
    assert_eq!(
        kept_by_default(&[
            monday - 1,
            monday,
            monday + 3 * DAY,
            sunday,
            sunday + DAY - 1,
            monday + 7 * DAY
        ]),
        [0, 4, 5]
    );
}

#[test]
fn an_iso_week_that_spans_two_years_is_one_week() {
    // 2024-12-30 is a Monday.
    let monday = MONDAY + 364;
    let now = (monday + 50) * DAY;
    assert_eq!(
        kept(
            &[
                (monday - 1) * DAY,
                monday * DAY,
                (monday + 1) * DAY,
                (monday + 2) * DAY,
                (monday + 6) * DAY
            ],
            now,
            &Retention::default()
        ),
        [0, 4]
    );
}

#[test]
fn everything_goes_once_its_utc_day_is_more_than_90_days_ago() {
    let day = (TODAY - 90) * DAY;
    assert_eq!(kept_by_default(&[day - DAY, day - 1, day]), [2]);
}

#[test]
fn of_two_versions_of_one_moment_the_larger_id_stays() {
    let at = (TODAY - 5) * DAY;
    assert_eq!(kept_by_default(&[at, at]), [1]);
}

#[test]
fn a_document_left_alone_for_a_year_loses_nothing_when_it_is_edited_again() {
    // Its last state was superseded a minute ago. How old its content is does not matter.
    assert_eq!(kept_by_default(&[NOW - 60 * SECOND]), [0]);
}

#[test]
fn an_organization_can_keep_less_or_more() {
    let short = Retention {
        keep_all_hours: 1,
        keep_daily_days: 1,
        keep_weekly_days: 1,
    };
    let times = [
        (TODAY - 2) * DAY,
        (TODAY - 1) * DAY,
        (TODAY - 1) * DAY + HOUR,
        NOW - HOUR,
        NOW - HOUR + 1,
    ];
    assert_eq!(kept(&times, NOW, &short), [2, 3, 4]);
    let long = Retention {
        keep_all_hours: 24 * 400,
        keep_daily_days: 400,
        keep_weekly_days: 400,
    };
    assert_eq!(kept(&times, NOW, &long), [0, 1, 2, 3, 4]);
}

#[test]
fn the_oldest_are_named_first_and_the_order_of_the_input_does_not_matter() {
    let day = (TODAY - 5) * DAY;
    let versions = [
        version(1, day + 3 * HOUR),
        version(2, day + HOUR),
        version(3, day + 4 * HOUR),
        version(4, day + 2 * HOUR),
    ];
    assert_eq!(
        expired_versions(&versions, NOW, &Retention::default()),
        [2, 4, 1].map(Uuid::from_u128)
    );
}

#[test]
fn an_empty_history_and_the_ends_of_the_clock_are_fine() {
    assert!(expired_versions(&[], NOW, &Retention::default()).is_empty());
    let most = Retention {
        keep_all_hours: 36_500 * 24,
        keep_daily_days: 36_500,
        keep_weekly_days: 36_500,
    };
    assert_eq!(kept(&[0, i64::MIN, i64::MAX], NOW, &most), [0, 2]);
}

/// A small random generator (splitmix64), so a failing case comes back on every run.
struct Dice(u64);

impl Dice {
    fn below(&mut self, limit: i64) -> i64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        i64::try_from((z ^ (z >> 31)) % u64::try_from(limit).unwrap()).unwrap()
    }
}

/// The versions that stay, found another way: one map entry per window and bucket, the newest wins.
fn reference(versions: &[SupersededVersion], now: i64, rule: &Retention) -> BTreeSet<Uuid> {
    let first_day = |days: i32| (now - i64::from(days) * DAY).div_euclid(DAY);
    let mut newest: BTreeMap<(u8, i64), (i64, Uuid)> = BTreeMap::new();
    let mut kept = BTreeSet::new();
    for version in versions {
        let at = version.superseded_at_micros;
        let day = at.div_euclid(DAY);
        let bucket = if now - at < i64::from(rule.keep_all_hours) * HOUR {
            kept.insert(version.id);
            continue;
        } else if day >= first_day(rule.keep_daily_days) {
            (0, day)
        } else if day >= first_day(rule.keep_weekly_days) {
            (1, (day - MONDAY).div_euclid(7))
        } else {
            continue;
        };
        let entry = newest.entry(bucket).or_insert((at, version.id));
        *entry = (*entry).max((at, version.id));
    }
    kept.extend(newest.into_values().map(|(_, id)| id));
    kept
}

fn survivors(versions: &[SupersededVersion], now: i64, rule: &Retention) -> Vec<SupersededVersion> {
    let gone: BTreeSet<Uuid> = expired_versions(versions, now, rule).into_iter().collect();
    versions
        .iter()
        .filter(|version| !gone.contains(&version.id))
        .cloned()
        .collect()
}

#[test]
fn how_often_the_pass_runs_does_not_change_what_stays() {
    let mut dice = Dice(7);
    for round in 0..400 {
        let rule = if round % 2 == 0 {
            Retention::default()
        } else {
            let keep_daily_days = i32::try_from(1 + dice.below(12)).unwrap();
            Retention {
                keep_all_hours: i32::try_from(1 + dice.below(i64::from(keep_daily_days) * 24))
                    .unwrap(),
                keep_daily_days,
                keep_weekly_days: keep_daily_days + i32::try_from(dice.below(30)).unwrap(),
            }
        };
        // Bursts of a few minutes apart and pauses of days, over about 120 days.
        let mut at = NOW;
        let versions: Vec<_> = (0..120_u128)
            .map(|id| {
                at += if dice.below(3) == 0 {
                    dice.below(3 * DAY)
                } else {
                    dice.below(HOUR)
                };
                version(id, at)
            })
            .collect();
        let end = at + dice.below(100 * DAY);

        let mut often = versions.clone();
        let mut now = NOW;
        while now < end {
            // A pass only sees what has happened by then, and may stop halfway.
            let (past, future): (Vec<_>, Vec<_>) = often
                .into_iter()
                .partition(|version| version.superseded_at_micros <= now);
            let gone = expired_versions(&past, now, &rule);
            let part = usize::try_from(dice.below(4)).unwrap();
            let deleted: BTreeSet<Uuid> = if part == 0 {
                gone.into_iter().step_by(2).collect()
            } else {
                gone.into_iter().collect()
            };
            often = past
                .into_iter()
                .filter(|version| !deleted.contains(&version.id))
                .chain(future)
                .collect();
            now += 1 + dice.below(2 * DAY);
        }

        let once = survivors(&versions, end, &rule);
        assert_eq!(survivors(&often, end, &rule), once, "round {round}");
        assert_eq!(
            once.iter()
                .map(|version| version.id)
                .collect::<BTreeSet<_>>(),
            reference(&versions, end, &rule),
            "round {round}"
        );
    }
}
