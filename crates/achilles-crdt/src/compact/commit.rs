//! The write phase of a compaction (plan items 20 to 22, 24 and 25a). Each commit is one transaction
//! that opens with `begin_request`, which sets `lock_timeout` to 5 s. It locks in the order of the
//! lock rule in `steps`, and it writes nothing when the head no longer reads what prepare read.

use std::collections::BTreeSet;
use std::time::Duration;

use achilles_db::begin_request;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::compact::pins;
use crate::compact::steps::{self, ContentUpdated, HeadMove};
use crate::compact::{CompactKind, CompactOutcome, MergePlan, Prepared, PromotePlan, RepinPlan};
use crate::error::CrdtError;
use crate::snapshot::{SnapshotMeta, StorageBackend};
use crate::store::CrdtStore;
use crate::worker::backoff_after;

/// Runs the commit of `prepared`.
pub(crate) async fn commit(
    store: &CrdtStore,
    prepared: Prepared,
) -> Result<CompactOutcome, CrdtError> {
    match prepared {
        Prepared::Nothing(outcome) => Ok(outcome),
        Prepared::Promote(plan) => promote(store, plan).await,
        Prepared::Merge(plan) => merge(store, plan).await,
        Prepared::Repin(plan) => repin(store, plan).await,
    }
}

/// Ends a commit that writes nothing: the transaction rolls back and `outcome` is returned.
async fn abandon(
    tx: Transaction<'static, Postgres>,
    outcome: CompactOutcome,
) -> Result<CompactOutcome, CrdtError> {
    tx.rollback().await?;
    Ok(outcome)
}

/// Promotes the `working` head to `checkpoint` (plan item 24). When the snapshot is no longer
/// `working`, the head only loses its `dirty_since`, so it leaves the worker's queue. When the pins
/// are incomplete, the same transaction re-pins the snapshot (plan item 25a).
async fn promote(store: &CrdtStore, plan: PromotePlan) -> Result<CompactOutcome, CrdtError> {
    let mut tx = begin_request(&store.pool).await?;
    if !steps::lock_asset(&mut tx, plan.org_id, plan.asset_id).await? {
        return abandon(tx, CompactOutcome::Gone).await;
    }
    let Some(head) = steps::lock_head(&mut tx, plan.org_id, plan.asset_id).await? else {
        return abandon(tx, CompactOutcome::Gone).await;
    };
    // An append since prepare leaves last_seq above compacted_seq. The retry merges that update.
    let unchanged = head.reads(plan.generation, plan.compacted_seq, Some(plan.snapshot_id));
    if !unchanged || head.last_seq != head.compacted_seq {
        return abandon(tx, CompactOutcome::Conflicted).await;
    }

    let outcome =
        if steps::promote_working(&mut tx, plan.org_id, plan.asset_id, plan.snapshot_id).await? {
            steps::stamp_checkpoint(&mut tx, plan.org_id, plan.asset_id).await?;
            CompactOutcome::Promoted {
                snapshot_id: plan.snapshot_id,
            }
        } else {
            steps::clear_dirty(&mut tx, plan.org_id, plan.asset_id).await?;
            CompactOutcome::NothingToDo
        };
    if let Some(blob_ids) = &plan.repin {
        // Both steps above reset the failure count, so the re-pin starts from zero.
        repin_steps(
            &mut tx,
            store,
            plan.org_id,
            plan.asset_id,
            plan.snapshot_id,
            blob_ids,
            0,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(outcome)
}

/// Merges the pending updates into a new snapshot (plan items 20 to 22). The new snapshot's row and
/// payload go in before the head lock, so a conflict rolls them back and the payload write does not
/// hold up appends.
async fn merge(store: &CrdtStore, plan: MergePlan) -> Result<CompactOutcome, CrdtError> {
    let mut tx = begin_request(&store.pool).await?;
    let (org, asset) = (plan.org_id, plan.asset_id);
    if !steps::lock_asset(&mut tx, org, asset).await? {
        return abandon(tx, CompactOutcome::Gone).await;
    }
    insert_merged(&mut tx, store, &plan).await?;

    let Some(head) = steps::lock_head(&mut tx, org, asset).await? else {
        return abandon(tx, CompactOutcome::Gone).await;
    };
    if !head.reads(
        plan.generation,
        plan.compacted_seq,
        plan.current_snapshot_id,
    ) {
        return abandon(tx, CompactOutcome::Conflicted).await;
    }

    apply_merged(&mut tx, store, &plan, plan.kind.snapshot_kind()).await?;
    tx.commit().await?;
    wake_outbox(store);
    Ok(CompactOutcome::Compacted {
        snapshot_id: plan.snapshot_id,
        compacted_seq: plan.last_seq,
    })
}

/// Inserts the snapshot row and payload of `plan`. The caller has locked the asset, not yet the head.
pub(crate) async fn insert_merged(
    tx: &mut Transaction<'static, Postgres>,
    store: &CrdtStore,
    plan: &MergePlan,
) -> Result<(), CrdtError> {
    let meta = SnapshotMeta {
        id: plan.snapshot_id,
        org_id: plan.org_id,
        asset_id: plan.asset_id,
        size_bytes: plan.size_bytes,
        sha256: plan.sha256,
        storage_backend: StorageBackend::Pg,
        storage_key: None,
    };
    steps::insert_snapshot(
        tx,
        store.snapshots.as_ref(),
        &meta,
        plan.kind.snapshot_kind(),
        plan.generation,
        plan.last_seq,
        &plan.stored,
    )
    .await
}

/// Moves the head to the inserted snapshot of `plan` and writes the outbox row with `reason`. The
/// caller holds the head lock and has found the head unchanged.
pub(crate) async fn apply_merged(
    tx: &mut Transaction<'static, Postgres>,
    store: &CrdtStore,
    plan: &MergePlan,
    reason: &'static str,
) -> Result<(), CrdtError> {
    let (org, asset) = (plan.org_id, plan.asset_id);
    // The previous snapshot is locked after the head. It is deleted only when it is `working`.
    let replaced = match plan.current_snapshot_id {
        Some(previous) => previous_working(tx, org, previous).await?,
        None => None,
    };
    let old_pins = match replaced {
        Some(previous) => pins::pinned_blobs(tx, org, previous).await?,
        None => BTreeSet::new(),
    };

    let states = pins::classify(tx, org, &plan.blob_ids).await?;
    steps::move_head(
        tx,
        org,
        asset,
        &HeadMove {
            snapshot_id: plan.snapshot_id,
            compacted_seq: plan.last_seq,
            merged_count: plan.merged_count,
            merged_bytes: plan.merged_bytes,
            checkpoint: plan.kind == CompactKind::Checkpoint,
            pins_incomplete: states.pending,
        },
    )
    .await?;
    // The kept blobs are locked before the old pins go. A `blob.reclaim` holds the blob's row while it
    // checks the pins, so deleting a pin first and then waiting for its blob would deadlock.
    let pinned = pins::release_and_pin(
        tx,
        store.releaser.as_ref(),
        org,
        asset,
        plan.snapshot_id,
        &states.ready,
    )
    .await?;
    if let Some(previous) = replaced {
        steps::delete_snapshot(tx, org, asset, previous).await?;
        pins::reclaim_dropped(tx, org, &old_pins, &pinned).await?;
    }
    steps::delete_updates_through(tx, org, asset, plan.generation, plan.last_seq).await?;

    steps::insert_content_updated(
        tx,
        &ContentUpdated {
            org_id: org,
            asset_id: asset,
            asset_kind: plan.asset_kind,
            generation: plan.generation,
            snapshot_id: plan.snapshot_id,
            compacted_seq: plan.last_seq,
            reason,
        },
    )
    .await
}

/// Re-pins the current snapshot (plan item 25a): pins the ready blobs its content references that no
/// pin holds yet. The snapshot itself does not change, and nothing is written for the outbox.
async fn repin(store: &CrdtStore, plan: RepinPlan) -> Result<CompactOutcome, CrdtError> {
    let mut tx = begin_request(&store.pool).await?;
    let (org, asset) = (plan.org_id, plan.asset_id);
    if !steps::lock_asset(&mut tx, org, asset).await? {
        return abandon(tx, CompactOutcome::Gone).await;
    }
    let Some(head) = steps::lock_head(&mut tx, org, asset).await? else {
        return abandon(tx, CompactOutcome::Gone).await;
    };
    if !head.reads(plan.generation, plan.compacted_seq, Some(plan.snapshot_id)) {
        return abandon(tx, CompactOutcome::Conflicted).await;
    }
    repin_steps(
        &mut tx,
        store,
        org,
        asset,
        plan.snapshot_id,
        &plan.blob_ids,
        head.compaction_failures,
    )
    .await?;
    tx.commit().await?;
    Ok(CompactOutcome::NothingToDo)
}

/// Pins the ready blobs of `blob_ids` that snapshot `snapshot_id` does not pin yet, then records on
/// the head whether a blob is still pending (plan items 25a and 26). `failures` is the head's failure
/// count before this re-pin. A re-pin that leaves a blob pending counts as no progress: the head
/// backs off as after a failed compaction. A re-pin that clears the flag resets the count.
async fn repin_steps(
    tx: &mut Transaction<'static, Postgres>,
    store: &CrdtStore,
    org: Uuid,
    asset: Uuid,
    snapshot_id: Uuid,
    blob_ids: &BTreeSet<Uuid>,
    failures: i64,
) -> Result<(), CrdtError> {
    let existing = pins::pinned_blobs(tx, org, snapshot_id).await?;
    let missing: BTreeSet<Uuid> = blob_ids.difference(&existing).copied().collect();
    let states = pins::classify(tx, org, &missing).await?;
    pins::release_and_pin(
        tx,
        store.releaser.as_ref(),
        org,
        asset,
        snapshot_id,
        &states.ready,
    )
    .await?;
    let (failures, wait) = if states.pending {
        let failures = failures.saturating_add(1);
        (failures, backoff_after(failures, &store.config.policy))
    } else {
        (0, Duration::ZERO)
    };
    steps::set_pins_incomplete(tx, org, asset, states.pending, failures, wait).await
}

/// The snapshot `previous` when it is `working`, `None` when it is kept (`checkpoint` or `named`).
/// Locks the row (plan item 20: the kind is re-read under the head lock).
async fn previous_working(
    tx: &mut Transaction<'static, Postgres>,
    org: Uuid,
    previous: Uuid,
) -> Result<Option<Uuid>, CrdtError> {
    match steps::lock_snapshot_kind(tx, org, previous).await? {
        Some(kind) if kind == "working" => Ok(Some(previous)),
        Some(_) => Ok(None),
        None => Err(CrdtError::SnapshotUnavailable),
    }
}

/// Wakes the outbox dispatcher after a commit. A wake with no waiter is kept for the next one.
pub(crate) fn wake_outbox(store: &CrdtStore) {
    if let Some(wake) = &store.outbox_wake {
        wake.notify_one();
    }
}
