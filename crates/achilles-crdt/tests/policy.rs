//! Acceptance items 26 and 27 of plan section 5: `decide` at both sides of every boundary of the
//! checkpoint rule, the size classes, the count and byte thresholds, the idle rules and the 600 s
//! rule. This target needs no database. Each test panics in todo!() until slice B lands `decide`.
//! Written by slice TB before the build; do not edit to make a test pass.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_crdt::{CompactKind, CompactionPolicy, HeadStats, SnapshotKind, decide};

/// The small-snapshot ceiling of the defaults (262,144 bytes).
const SMALL: i64 = 262_144;

/// A fixed "now", so every idle and dirty time is measured from one point.
fn now() -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(2_000_000_000)
}

/// A head with `pending` updates of `bytes` bytes in all. `snapshot` is the stored size of its
/// current snapshot, `None` for no snapshot. `idle` is the age of its last update and `dirty` the age
/// of its first update since the last checkpoint, in seconds.
fn head(
    pending: i64,
    bytes: i64,
    snapshot: Option<i64>,
    idle: Option<u64>,
    dirty: Option<u64>,
) -> HeadStats {
    HeadStats {
        pending_count: pending,
        pending_bytes: bytes,
        snapshot_bytes: snapshot,
        last_update_at: idle.map(|secs| now() - Duration::from_secs(secs)),
        dirty_since: dirty.map(|secs| now() - Duration::from_secs(secs)),
        head_kind: snapshot.map(|_| SnapshotKind::Working),
    }
}

fn decision(stats: &HeadStats) -> Option<CompactKind> {
    decide(stats, now(), &CompactionPolicy::default())
}

#[test]
fn the_checkpoint_rule_fires_at_720_seconds_of_dirtiness_and_not_a_second_sooner() {
    assert_eq!(
        decision(&head(1, 1, None, Some(0), Some(720))),
        Some(CompactKind::Checkpoint)
    );
    assert_eq!(decision(&head(1, 1, None, Some(0), Some(719))), None);
}

#[test]
fn the_checkpoint_rule_needs_no_pending_update_and_comes_before_the_size_rule() {
    assert_eq!(
        decision(&head(0, 0, Some(SMALL), Some(10_000), Some(720))),
        Some(CompactKind::Checkpoint)
    );
    // The size rule alone would compact this head as Working, but the checkpoint rule wins.
    assert_eq!(
        decision(&head(1, 1, None, Some(60), Some(720))),
        Some(CompactKind::Checkpoint)
    );
}

#[test]
fn a_head_without_a_snapshot_is_small_and_compacts_at_30_idle_seconds() {
    assert_eq!(
        decision(&head(1, 1, None, Some(30), None)),
        Some(CompactKind::Working)
    );
    assert_eq!(decision(&head(1, 1, None, Some(29), None)), None);
}

#[test]
fn a_small_snapshot_compacts_at_500_pending_updates_and_not_at_499() {
    assert_eq!(
        decision(&head(500, 1, Some(SMALL), Some(0), None)),
        Some(CompactKind::Working)
    );
    assert_eq!(decision(&head(499, 1, Some(SMALL), Some(0), None)), None);
}

#[test]
fn a_small_snapshot_compacts_at_one_mebibyte_of_pending_bytes_and_not_one_byte_less() {
    assert_eq!(
        decision(&head(1, 1_048_576, Some(SMALL), Some(0), None)),
        Some(CompactKind::Working)
    );
    assert_eq!(
        decision(&head(1, 1_048_575, Some(SMALL), Some(0), None)),
        None
    );
}

#[test]
fn a_snapshot_of_256_kib_is_small_and_one_byte_more_is_large() {
    // Small: the 30 s idle rule applies.
    assert_eq!(
        decision(&head(1, 1, Some(SMALL), Some(30), None)),
        Some(CompactKind::Working)
    );
    // Large: 30 s of idle time is not enough.
    assert_eq!(decision(&head(1, 1, Some(SMALL + 1), Some(30), None)), None);
}

#[test]
fn a_large_snapshot_compacts_at_a_quarter_of_its_size_with_a_256_kib_floor() {
    // 1,000,000 bytes: max(262,144, 250,000) = 262,144.
    assert_eq!(
        decision(&head(1, 262_143, Some(1_000_000), Some(0), None)),
        None
    );
    assert_eq!(
        decision(&head(1, 262_144, Some(1_000_000), Some(0), None)),
        Some(CompactKind::Working)
    );
    // 4,000,000 bytes: max(262,144, 1,000,000) = 1,000,000.
    assert_eq!(
        decision(&head(1, 999_999, Some(4_000_000), Some(0), None)),
        None
    );
    assert_eq!(
        decision(&head(1, 1_000_000, Some(4_000_000), Some(0), None)),
        Some(CompactKind::Working)
    );
}

#[test]
fn a_large_snapshot_compacts_at_its_pending_count_with_a_2000_floor() {
    // 1,000,000 bytes: max(2,000, 1,953) = 2,000.
    assert_eq!(
        decision(&head(1999, 1, Some(1_000_000), Some(0), None)),
        None
    );
    assert_eq!(
        decision(&head(2000, 1, Some(1_000_000), Some(0), None)),
        Some(CompactKind::Working)
    );
    // 2,048,000 bytes: max(2,000, 4,000) = 4,000.
    assert_eq!(
        decision(&head(3999, 1, Some(2_048_000), Some(0), None)),
        None
    );
    assert_eq!(
        decision(&head(4000, 1, Some(2_048_000), Some(0), None)),
        Some(CompactKind::Working)
    );
}

#[test]
fn a_large_snapshot_compacts_after_120_idle_seconds_once_pending_bytes_reach_a_twentieth() {
    // 1,000,000 bytes: the idle rule needs 1,000,000 / 20 = 50,000 pending bytes.
    assert_eq!(
        decision(&head(1, 50_000, Some(1_000_000), Some(120), None)),
        Some(CompactKind::Working)
    );
    assert_eq!(
        decision(&head(1, 50_000, Some(1_000_000), Some(119), None)),
        None
    );
    assert_eq!(
        decision(&head(1, 49_999, Some(1_000_000), Some(120), None)),
        None
    );
}

#[test]
fn any_head_with_pending_updates_compacts_after_600_idle_seconds() {
    assert_eq!(
        decision(&head(1, 1, Some(1_000_000), Some(600), None)),
        Some(CompactKind::Working)
    );
    assert_eq!(
        decision(&head(1, 1, Some(1_000_000), Some(599), None)),
        None
    );
}

#[test]
fn a_head_without_pending_updates_is_not_compacted_by_the_size_rule() {
    assert_eq!(
        decision(&head(0, 0, Some(1_000_000), Some(10_000), None)),
        None
    );
    assert_eq!(decision(&head(0, 0, None, Some(10_000), None)), None);
}
