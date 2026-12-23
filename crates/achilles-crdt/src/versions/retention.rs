//! Which superseded versions of a document the retention rule deletes. A pure function: no database
//! and no clock.

use uuid::Uuid;

const HOUR_MICROS: i64 = 3_600_000_000;
const DAY_MICROS: i64 = 24 * HOUR_MICROS;

/// How long the automatic versions of an organization's documents stay, counted from the moment a
/// version stopped being the live state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Retention {
    /// Every version stays this long.
    pub keep_all_hours: i32,
    /// Then the newest of each UTC day, until that day is this many days ago.
    pub keep_daily_days: i32,
    /// Then the newest of each ISO week (from Monday, UTC), until the day is this many days ago.
    pub keep_weekly_days: i32,
}

impl Default for Retention {
    fn default() -> Self {
        Self {
            keep_all_hours: 24,
            keep_daily_days: 30,
            keep_weekly_days: 90,
        }
    }
}

/// One automatic version that is not the live state any more.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SupersededVersion {
    pub id: Uuid,
    /// When it stopped being the live state, in microseconds since the Unix epoch.
    pub superseded_at_micros: i64,
}

/// The versions of one document that `rule` deletes at `now_micros`, oldest first.
///
/// `versions` are all the document's superseded checkpoints, in any order. The windows of days and
/// weeks end at midnight UTC, so a whole day changes windows at once. That is what makes the result
/// independent of how often this runs: a version stays up to a day longer than the number says, never
/// shorter.
pub fn expired_versions(
    versions: &[SupersededVersion],
    now_micros: i64,
    rule: &Retention,
) -> Vec<Uuid> {
    let mut newest_first: Vec<&SupersededVersion> = versions.iter().collect();
    newest_first.sort_unstable_by_key(|version| {
        std::cmp::Reverse((version.superseded_at_micros, version.id))
    });
    let keep_all = i64::from(rule.keep_all_hours).saturating_mul(HOUR_MICROS);
    let first_daily_day = first_day(now_micros, rule.keep_daily_days);
    let first_weekly_day = first_day(now_micros, rule.keep_weekly_days);

    // A later version is never in an older window or bucket, so one bucket's versions are
    // neighbours here and the first of them is its newest.
    let mut taken = None;
    let mut expired = Vec::new();
    for version in newest_first {
        let at = version.superseded_at_micros;
        if now_micros.saturating_sub(at) < keep_all {
            continue;
        }
        let day = at.div_euclid(DAY_MICROS);
        let bucket = if day >= first_daily_day {
            Bucket::Day(day)
        } else if day >= first_weekly_day {
            // Day 0 of the epoch was a Thursday, so weeks start 3 days before it.
            Bucket::Week(day.saturating_add(3).div_euclid(7))
        } else {
            expired.push(version.id);
            continue;
        };
        if taken.replace(bucket) == Some(bucket) {
            expired.push(version.id);
        }
    }
    expired.reverse();
    expired
}

/// The versions that compete for one place: those of a UTC day, or of an ISO week.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Bucket {
    Day(i64),
    Week(i64),
}

/// The UTC day, counted from the epoch, that was `days_ago` days before `now_micros`.
fn first_day(now_micros: i64, days_ago: i32) -> i64 {
    now_micros
        .saturating_sub(i64::from(days_ago).saturating_mul(DAY_MICROS))
        .div_euclid(DAY_MICROS)
}
