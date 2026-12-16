//! The compaction decision (plan section 5, items 26 and 27). `decide` is pure: the worker builds one
//! [`HeadStats`] per head, and `tests/policy.rs` checks every boundary without a database. Bodies
//! land in slice B.
#![expect(clippy::todo, unused_variables, reason = "bodies land in slice B")]

use std::time::SystemTime;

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
    todo!()
}
