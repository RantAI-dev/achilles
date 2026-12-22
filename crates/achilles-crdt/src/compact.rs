//! Compaction (plan section 5, items 18 to 25a). The pending updates of a head merge into a snapshot,
//! or a `working` head with no pending update is promoted, or a head whose blob pins are incomplete
//! is re-pinned. `prepare_compaction` reads the head and merges outside any transaction;
//! `commit_compaction` writes in one transaction if the head still reads what prepare read.
//!
//! The submodules: `prepare` (the read and the decision), `merge` (the byte-level merge), `commit`
//! (the transactions), `steps` (the SQL steps W4-3b reuses) and `pins` (blob pins and reclaim).

pub(crate) mod commit;
pub(crate) mod merge;
pub(crate) mod pins;
pub(crate) mod prepare;
pub(crate) mod steps;

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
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

impl CompactKind {
    /// The `kind` column of the snapshot row this kind writes, and the `reason` of its outbox row.
    pub(crate) const fn snapshot_kind(self) -> &'static str {
        match self {
            CompactKind::Working => "working",
            CompactKind::Checkpoint => "checkpoint",
        }
    }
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
    /// A promotion of the `working` head to `checkpoint`, or a checkpoint of a head that is already
    /// `checkpoint` or `named`, which only clears `dirty_since`. With incomplete pins, a promotion
    /// also re-pins the snapshot.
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
    pub(crate) org_id: Uuid,
    pub(crate) asset_id: Uuid,
    /// The asset's kind. It names the extractor and the outbox payload.
    pub(crate) asset_kind: AssetKind,
    /// The kind asked for. It sets the kind of the new snapshot: `working` or `checkpoint`.
    pub(crate) kind: CompactKind,
    /// `G`, the generation prepare read.
    pub(crate) generation: i64,
    /// `C`, the compacted seq prepare read.
    pub(crate) compacted_seq: i64,
    /// `S`, the current snapshot prepare read.
    pub(crate) current_snapshot_id: Option<Uuid>,
    /// `L`, the last seq the merge covers.
    pub(crate) last_seq: i64,
    /// The updates the merge folds in, `L - C`, and their bytes.
    pub(crate) merged_count: i64,
    pub(crate) merged_bytes: i64,
    /// The new snapshot row: its id, stored size, SHA-256 and zstd bytes.
    pub(crate) snapshot_id: Uuid,
    pub(crate) size_bytes: i64,
    pub(crate) sha256: [u8; 32],
    pub(crate) stored: Vec<u8>,
    /// The blob ids the extractor found in the merged document.
    pub(crate) blob_ids: BTreeSet<Uuid>,
}

/// A promotion of the snapshot `snapshot_id`, prepared with no pending update. The commit promotes
/// it only if it is `working`; otherwise it clears `dirty_since` and returns `NothingToDo`. When the
/// head's pins are incomplete, the same commit also re-pins the snapshot (plan item 25a).
#[derive(Debug)]
pub struct PromotePlan {
    org_id: Uuid,
    asset_id: Uuid,
    /// `G`, `C` and `S` as prepare read them.
    generation: i64,
    compacted_seq: i64,
    snapshot_id: Uuid,
    /// The blob ids the snapshot references, when the head's pins are incomplete. `None` otherwise.
    repin: Option<BTreeSet<Uuid>>,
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
        for _ in 0..self.config.max_commit_attempts.max(1) {
            let prepared = self.prepare_compaction(asset_id, kind).await?;
            let outcome = self.commit_compaction(prepared).await?;
            if outcome != CompactOutcome::Conflicted {
                return Ok(outcome);
            }
        }
        Ok(CompactOutcome::Conflicted)
    }

    /// Compacts `asset_id` as a checkpoint (plan item 25). W4-3 calls it when a room closes.
    pub async fn checkpoint(&self, asset_id: Uuid) -> Result<CompactOutcome, CrdtError> {
        self.compact(asset_id, CompactKind::Checkpoint).await
    }

    /// Reads the head, the current snapshot and the pending updates in one read-only transaction,
    /// then merges them outside any transaction (plan items 18 and 19). Public so that tests can
    /// put other writes between this and [`CrdtStore::commit_compaction`].
    pub async fn prepare_compaction(
        &self,
        asset_id: Uuid,
        kind: CompactKind,
    ) -> Result<Prepared, CrdtError> {
        prepare::prepare(self, asset_id, kind).await
    }

    /// Writes a prepared compaction in one transaction, if the head still reads what prepare read
    /// (plan items 20 to 22, 24 and 25a).
    pub async fn commit_compaction(&self, prepared: Prepared) -> Result<CompactOutcome, CrdtError> {
        commit::commit(self, prepared).await
    }
}
