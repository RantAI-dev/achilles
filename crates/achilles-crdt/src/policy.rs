//! The compaction decision (plan section 5, items 26 and 27). `decide` is pure: the worker builds one
//! [`HeadStats`] per head, and `tests/policy.rs` checks every boundary without a database.

use std::time::{Duration, SystemTime};

use crate::compact::CompactKind;
use crate::config::CompactionPolicy;

/// The kind of a head's current snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotKind {
    Working,
    Checkpoint,
    Named,
}

/// What the worker reads about one head: its counters, the size of its current snapshot and its
/// three timestamps. The worker converts the `timestamptz` columns to `SystemTime` with
/// `EXTRACT(EPOCH ...)`, because the workspace's sqlx build has no date-time feature. Idle time is
/// `now - last_update_at`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadStats {
    /// `crdt_heads.pending_count`: the updates after `compacted_seq`.
    pub pending_count: i64,
    /// `crdt_heads.pending_bytes`.
    pub pending_bytes: i64,
    /// `size_bytes` of the current snapshot. `None` when the head has none, which makes it small.
    pub snapshot_bytes: Option<i64>,
    /// `crdt_heads.last_update_at`. `None` when no update was ever appended.
    pub last_update_at: Option<SystemTime>,
    /// `crdt_heads.dirty_since`: the first update since the last checkpoint.
    pub dirty_since: Option<SystemTime>,
    /// The kind of the current snapshot. `None` when the head has none.
    pub head_kind: Option<SnapshotKind>,
}

/// Decides whether a head compacts now, and as what. The checkpoint rule (item 26) comes first: a
/// head dirty for `checkpoint_after` or longer is a checkpoint. Then the size rule (item 27) applies
/// to the head's size class. `None` means the head waits.
pub fn decide(
    stats: &HeadStats,
    now: SystemTime,
    policy: &CompactionPolicy,
) -> Option<CompactKind> {
    if let Some(dirty) = stats.dirty_since
        && elapsed(now, dirty) >= policy.checkpoint_after
    {
        return Some(CompactKind::Checkpoint);
    }
    // Item 27: a head without pending updates is never compacted by the size rule.
    if stats.pending_count <= 0 {
        return None;
    }
    let idle = |threshold: Duration| {
        stats
            .last_update_at
            .is_some_and(|at| elapsed(now, at) >= threshold)
    };
    // Any size: a head idle for `any_idle` with pending updates compacts.
    if idle(policy.any_idle) {
        return Some(CompactKind::Working);
    }
    let small = stats
        .snapshot_bytes
        .is_none_or(|bytes| bytes <= policy.small_snapshot_bytes);
    if small {
        let due = idle(policy.small_idle)
            || stats.pending_count >= policy.small_max_pending_count
            || stats.pending_bytes >= policy.small_max_pending_bytes;
        return due.then_some(CompactKind::Working);
    }
    let snapshot = stats.snapshot_bytes.unwrap_or(0);
    let bytes_due = stats.pending_bytes
        >= policy
            .large_pending_bytes_floor
            .max(snapshot / policy.large_pending_bytes_divisor.max(1));
    let count_due = stats.pending_count
        >= policy
            .large_pending_count_floor
            .max(snapshot / policy.large_pending_count_divisor.max(1));
    let idle_due = idle(policy.large_idle)
        && stats.pending_bytes >= snapshot / policy.large_idle_bytes_divisor.max(1);
    (bytes_due || count_due || idle_due).then_some(CompactKind::Working)
}

/// The time from `earlier` to `now`. A time in the future counts as zero.
pub(crate) fn elapsed(now: SystemTime, earlier: SystemTime) -> Duration {
    now.duration_since(earlier).unwrap_or(Duration::ZERO)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn a_time_in_the_future_has_no_elapsed_time() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(100);
        let later = now + Duration::from_secs(5);
        assert_eq!(elapsed(now, later), Duration::ZERO);
        assert_eq!(elapsed(later, now), Duration::from_secs(5));
    }

    #[test]
    fn a_head_with_no_snapshot_and_no_pending_update_waits() {
        let stats = HeadStats {
            pending_count: 0,
            pending_bytes: 0,
            snapshot_bytes: None,
            last_update_at: Some(SystemTime::UNIX_EPOCH),
            dirty_since: None,
            head_kind: None,
        };
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(10_000);
        assert_eq!(decide(&stats, now, &CompactionPolicy::default()), None);
    }
}
