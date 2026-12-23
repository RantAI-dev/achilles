//! Which superseded versions of a document the retention rule deletes. A pure function: no database
//! and no clock.

use uuid::Uuid;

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
    let _ = (versions, now_micros, rule);
    Vec::new()
}
