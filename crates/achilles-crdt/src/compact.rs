//! Compaction (plan section 5, items 18 to 25a): the pending updates of a head merge into a snapshot,
//! or a `working` head with no pending update is promoted. `prepare_compaction` reads the head and
//! merges outside any transaction; `commit_compaction` checks the head is unchanged and writes in one
//! transaction. Bodies land in slice B.
#![expect(
    clippy::todo,
    unused_variables,
    dead_code,
    reason = "bodies land in slice B; the plan fields are read by commit"
)]

use std::collections::BTreeSet;

use uuid::Uuid;

use crate::error::CrdtError;
use crate::store::CrdtStore;

/// What a compaction does to a head.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum CompactKind {
    /// Merges the pending updates into a new `working` snapshot.
    Working,
    /// Merges the pending updates into a new `checkpoint` snapshot, or promotes a `working` head
    /// that has no pending update.
    Checkpoint,
}

/// The result of a compaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum CompactOutcome {
    /// A new snapshot became the current one. It covers the updates up to `compacted_seq`.
    Compacted {
        snapshot_id: Uuid,
        compacted_seq: i64,
    },
    /// The `working` snapshot `snapshot_id` became a `checkpoint` under the same id.
    Promoted { snapshot_id: Uuid },
    /// Nothing was written: no pending update, no extractor work left, or a repin that changed no
    /// snapshot.
    NothingToDo,
    /// The head moved between prepare and commit on every attempt tried.
    Conflicted,
    /// The asset or its head no longer exists.
    Gone,
}

/// A compaction read and merged by [`CrdtStore::prepare_compaction`] and waiting for
/// [`CrdtStore::commit_compaction`]. Only prepare builds one, so the plan types keep their fields
/// private.
#[derive(Debug)]
#[non_exhaustive]
pub enum Prepared {
    /// Nothing to write. The outcome is what the commit returns.
    Nothing(CompactOutcome),
    /// A promotion of the `working` head to `checkpoint`.
    Promote(PromotePlan),
    /// A merge of the pending updates into a new snapshot.
    Merge(MergePlan),
    /// A re-pin: the current snapshot's blob references that no pin holds yet (plan item 25a).
    Repin(RepinPlan),
}

/// A merge. Prepare reads the head as `(G, C, S)`, the generation, compacted seq and current
/// snapshot, and merges the updates `C < seq <= L`. Commit writes only if the head still reads
/// `(G, C, S)`.
#[derive(Debug)]
pub struct MergePlan {
    org_id: Uuid,
    asset_id: Uuid,
    /// The kind asked for. It sets the kind of the new snapshot: `working` or `checkpoint`.
    kind: CompactKind,
    /// `G`, the generation prepare read.
    generation: i64,
    /// `C`, the compacted seq prepare read.
    compacted_seq: i64,
    /// `S`, the current snapshot prepare read.
    current_snapshot_id: Option<Uuid>,
    /// `L`, the last seq the merge covers.
    last_seq: i64,
    /// The updates the merge folds in, `L - C`, and their bytes.
    merged_count: i64,
    merged_bytes: i64,
    /// The new snapshot row: its id, stored size, SHA-256 and zstd bytes.
    snapshot_id: Uuid,
    size_bytes: i64,
    sha256: [u8; 32],
    stored: Vec<u8>,
    /// The blob ids the extractor found in the merged document.
    blob_ids: BTreeSet<Uuid>,
}

/// A promotion of the `working` snapshot `snapshot_id`, prepared with no pending update.
#[derive(Debug)]
pub struct PromotePlan {
    org_id: Uuid,
    asset_id: Uuid,
    /// `G`, `C` and `S` as prepare read them.
    generation: i64,
    compacted_seq: i64,
    snapshot_id: Uuid,
}

/// A repin of the current snapshot `snapshot_id`, prepared for a head with `pins_incomplete` and no
/// pending update (plan item 25a).
#[derive(Debug)]
pub struct RepinPlan {
    org_id: Uuid,
    asset_id: Uuid,
    /// `G`, `C` and `S` as prepare read them.
    generation: i64,
    compacted_seq: i64,
    snapshot_id: Uuid,
    /// The blob ids the current snapshot's content references.
    blob_ids: BTreeSet<Uuid>,
}

impl CrdtStore {
    /// Compacts `asset_id` as `kind`. Prepares and commits, and does both again when the commit
    /// finds the head moved, up to `max_commit_attempts` attempts in all (plan item 23).
    pub async fn compact(
        &self,
        asset_id: Uuid,
        kind: CompactKind,
    ) -> Result<CompactOutcome, CrdtError> {
        todo!()
    }

    /// Compacts `asset_id` as a checkpoint (plan item 25). W4-3 calls it when a room closes.
    pub async fn checkpoint(&self, asset_id: Uuid) -> Result<CompactOutcome, CrdtError> {
        todo!()
    }

    /// Reads the head, the current snapshot and the pending updates in one read-only transaction,
    /// then merges them outside any transaction (plan items 18 and 19). Public so that tests can
    /// put other writes between this and [`CrdtStore::commit_compaction`].
    pub async fn prepare_compaction(
        &self,
        asset_id: Uuid,
        kind: CompactKind,
    ) -> Result<Prepared, CrdtError> {
        todo!()
    }

    /// Writes a prepared compaction in one transaction, if the head still reads what prepare read
    /// (plan items 20 to 22, 24 and 25a).
    pub async fn commit_compaction(&self, prepared: Prepared) -> Result<CompactOutcome, CrdtError> {
        todo!()
    }
}
