//! Tunables of the store and the compaction policy. The defaults are the numbers of plan section 5.

use std::time::Duration;

/// Limits and tunables of [`crate::CrdtStore`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CrdtConfig {
    /// Largest single update, in bytes (1,048,576 allowed, 1,048,577 refused).
    pub max_update_bytes: usize,
    /// Most updates in one append batch.
    pub max_batch_updates: usize,
    /// Largest decompressed snapshot, in bytes. A longer one is `SnapshotCorrupt`.
    pub max_snapshot_bytes: usize,
    /// zstd compression level of the snapshot bytes.
    pub zstd_level: i32,
    /// Attempts of one compaction, prepare and commit together, before `Conflicted`.
    pub max_commit_attempts: u32,
    /// The longest a restore works under the head lock before it commits or gives up. A statement that
    /// runs when the limit passes ends by its own timer, at most one more limit later. Twice the limit
    /// must stay below the 5 s an append waits for that lock, or a restore that gives up would still
    /// cost a writer its socket.
    pub restore_lock_limit: Duration,
    /// When the worker compacts a head.
    pub policy: CompactionPolicy,
}

impl Default for CrdtConfig {
    fn default() -> Self {
        Self {
            max_update_bytes: 1_048_576,
            max_batch_updates: 256,
            max_snapshot_bytes: 268_435_456,
            zstd_level: 3,
            max_commit_attempts: 3,
            restore_lock_limit: Duration::from_secs(2),
            policy: CompactionPolicy::default(),
        }
    }
}

/// The thresholds of the compaction worker (plan section 5, item 26). Plain data: the decision
/// function that reads it is part of the worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactionPolicy {
    /// A snapshot at most this long is small. A head with no snapshot is small too.
    pub small_snapshot_bytes: i64,
    /// A small snapshot compacts after this much idle time.
    pub small_idle: Duration,
    /// A small snapshot compacts at this many pending updates.
    pub small_max_pending_count: i64,
    /// A small snapshot compacts at this many pending bytes.
    pub small_max_pending_bytes: i64,
    /// Floor of the pending-bytes threshold of a large snapshot: `max(floor, snapshot / divisor)`.
    pub large_pending_bytes_floor: i64,
    /// Divisor of the snapshot size in the pending-bytes threshold of a large snapshot.
    pub large_pending_bytes_divisor: i64,
    /// Floor of the pending-count threshold of a large snapshot: `max(floor, snapshot / divisor)`.
    pub large_pending_count_floor: i64,
    /// Divisor of the snapshot size in the pending-count threshold of a large snapshot.
    pub large_pending_count_divisor: i64,
    /// A large snapshot compacts after this much idle time, once its pending bytes reach
    /// `snapshot / large_idle_bytes_divisor`.
    pub large_idle: Duration,
    /// Divisor of the snapshot size in the idle threshold of a large snapshot.
    pub large_idle_bytes_divisor: i64,
    /// Any head with pending updates compacts after this much idle time.
    pub any_idle: Duration,
    /// A dirty head is checkpointed once its first update since the last checkpoint is this old.
    pub checkpoint_after: Duration,
    /// The worker polls the queue at this interval.
    pub poll_interval: Duration,
    /// Heads the worker takes from the queue per poll.
    pub batch_size: i64,
    /// First backoff after a failed compaction. It doubles per failure up to `backoff_max`.
    pub backoff_initial: Duration,
    /// Largest backoff after a failed compaction.
    pub backoff_max: Duration,
}

impl Default for CompactionPolicy {
    fn default() -> Self {
        Self {
            small_snapshot_bytes: 262_144,
            small_idle: Duration::from_secs(30),
            small_max_pending_count: 500,
            small_max_pending_bytes: 1_048_576,
            large_pending_bytes_floor: 262_144,
            large_pending_bytes_divisor: 4,
            large_pending_count_floor: 2_000,
            large_pending_count_divisor: 512,
            large_idle: Duration::from_secs(120),
            large_idle_bytes_divisor: 20,
            any_idle: Duration::from_secs(600),
            checkpoint_after: Duration::from_secs(720),
            poll_interval: Duration::from_secs(5),
            batch_size: 32,
            backoff_initial: Duration::from_secs(30),
            backoff_max: Duration::from_secs(900),
        }
    }
}
