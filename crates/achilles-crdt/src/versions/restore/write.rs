//! The steps of a restore under the head lock (plan item 20), in the lock order of plan P1: the head,
//! the snapshots, the organization's storage and the blobs, then pins, jobs, outbox and audit.

use std::collections::BTreeSet;
use std::time::Duration;

use sqlx::PgConnection;
use tokio::time::Instant;
use uuid::Uuid;

use super::{Request, Seen, Target, Tx};
use crate::compact::pins::{self, BlobStates};
use crate::compact::steps::{self, ContentUpdated, HeadLock};
use crate::compact::{MergePlan, commit, prepare};
use crate::error::CrdtError;
use crate::store::CrdtStore;
use crate::versions::{Restored, VersionChange, VersionError, VersionGuard, list, name, state};

/// Plan P10: PostgreSQL ends the work at the limit too, also while nothing runs in the transaction.
const LIMIT_SQL: &str = "SELECT set_config('statement_timeout', $1, true), \
     set_config('lock_timeout', $1, true), \
     set_config('idle_in_transaction_session_timeout', $2, true)";

const IDLE_LIMIT_SQL: &str = "SELECT set_config('idle_in_transaction_session_timeout', $1, true)";

/// How far the server's own statement deadline runs ahead of ours, so ours always passes first and
/// a `57014` never arrives before it.
const STATEMENT_GRACE_MILLIS: u128 = 100;

/// How long after the statement deadline an idle transaction is ended.
const IDLE_GRACE_MILLIS: u128 = 500;

const POINT_HEAD_SQL: &str = "UPDATE crdt_heads SET current_snapshot_id = $3, \
     generation = generation + 1, last_seq = 0, compacted_seq = 0, pending_count = 0, \
     pending_bytes = 0, pending_since = NULL, dirty_since = NULL, compaction_failures = 0, \
     next_compaction_at = NULL, pins_incomplete = $4, updated_at = now() \
     WHERE org_id = $1 AND asset_id = $2";

/// The merged checkpoint is never the head's, so the trigger never sees it leave.
const SUPERSEDE_SQL: &str = "UPDATE crdt_snapshots SET superseded_at = now(), \
     repin_at = CASE WHEN $4 THEN now() + interval '1 minute' END, updated_at = now() \
     WHERE org_id = $1 AND asset_id = $2 AND id = $3";

/// One write transaction that holds the head lock.
pub(super) struct Locked<'a> {
    pub(super) tx: &'a mut Tx,
    pub(super) store: &'a CrdtStore,
    pub(super) request: &'a Request<'a>,
    pub(super) target: &'a Target,
    pub(super) head: Option<HeadLock>,
    pub(super) deadline: Instant,
    /// The merge this transaction waits for. The caller waits for it too when it gives up.
    pub(super) merging: &'a mut Option<state::Merging>,
}

/// What a restore wrote and has not committed.
pub(super) struct Written {
    pub(super) restored: Restored,
    pub(super) generation: i64,
    pub(super) outbox_id: Uuid,
}

/// Checks the locked head and writes the restore. `seen` is `None` on the attempt that merges here.
/// `None` comes back when the head no longer reads what `seen` saw.
pub(super) async fn under_lock(
    mut locked: Locked<'_>,
    seen: Option<Seen>,
    guard: &dyn VersionGuard,
) -> Result<Option<Written>, VersionError> {
    limit(locked.tx, locked.deadline).await?;
    let scope = locked.request.scope;
    let (org, asset) = (scope.org_id, scope.asset_id);
    let target_id = locked.request.version_id;
    let expected = locked.request.expected_generation;
    let head = match locked.head {
        Some(head) if head.generation == expected => head,
        None if expected == crate::INITIAL_GENERATION => return Err(VersionError::NotFound),
        _ => return Err(VersionError::StaleGeneration),
    };
    match name::lock_version(locked.tx, scope, target_id).await? {
        Some((kind, _)) if kind != "working" => {}
        _ => return Err(VersionError::NotFound),
    }
    let merged = match seen {
        Some(seen) => {
            let read = seen.head;
            let same = head.reads(
                read.generation,
                read.compacted_seq,
                read.current_snapshot_id,
            ) && head.last_seq == read.last_seq;
            if !same {
                return Ok(None);
            }
            seen.merged
        }
        None => merge_here(&mut locked).await?,
    };
    let Locked {
        tx, store, target, ..
    } = locked;

    // The row is judged by what it reads now, not by what the read phase saw (plan P5).
    let working = match head.current_snapshot_id {
        Some(current) => {
            let (kind, _) = name::lock_version(tx, scope, current)
                .await?
                .ok_or(CrdtError::SnapshotUnavailable)?;
            (kind == "working").then_some(current)
        }
        None => None,
    };
    // A working snapshot that stays is promoted before the pointer moves, so the trigger keeps it.
    if merged.is_none()
        && let Some(current) = working
    {
        steps::promote_working(tx, org, asset, current).await?;
    }
    let replaced = working.filter(|_| merged.is_some());
    let old_pins = match replaced {
        Some(current) => pins::pinned_blobs(tx, org, current).await?,
        None => BTreeSet::new(),
    };

    let blobs = lock_blobs(tx, store, org, target_id, target, merged.as_deref()).await?;
    sqlx::query(POINT_HEAD_SQL)
        .bind(org)
        .bind(asset)
        .bind(target_id)
        .bind(blobs.target.pending)
        .execute(&mut **tx)
        .await
        .map_err(CrdtError::from)?;
    pins::insert_pins(tx, org, asset, target_id, &blobs.target.ready).await?;
    if let Some(plan) = &merged {
        let new_pins = keep(tx, plan, &blobs.kept).await?;
        // The pointer has left the row, and the kept blobs are locked, so the row and its pins go.
        if let Some(current) = replaced {
            steps::delete_snapshot(tx, org, asset, current).await?;
            pins::reclaim_dropped(tx, org, &old_pins, &new_pins).await?;
        }
    }
    steps::delete_updates_through(tx, org, asset, head.generation, head.last_seq).await?;

    let generation = head.generation + 1;
    let outbox_id = Uuid::now_v7();
    let event = ContentUpdated {
        org_id: org,
        asset_id: asset,
        asset_kind: target.asset_kind,
        generation,
        snapshot_id: target_id,
        compacted_seq: 0,
        reason: "restore",
    };
    steps::insert_content_updated_as(tx, outbox_id, &event).await?;

    let version = list::one(tx, org, asset, target_id).await?;
    let previous_version_id = merged
        .map(|plan| plan.snapshot_id)
        .or(head.current_snapshot_id);
    let change = VersionChange::Restored {
        version_id: target_id,
        previous_version_id,
        generation,
    };
    guard.record(tx, &change).await?;
    Ok(Some(Written {
        restored: Restored {
            version,
            generation,
            previous_version_id,
        },
        generation,
        outbox_id,
    }))
}

/// Ends the transaction if it sits idle past `limit`, set before the head lock is asked for.
pub(super) async fn limit_idle(conn: &mut PgConnection, limit: Duration) -> Result<(), CrdtError> {
    sqlx::query(IDLE_LIMIT_SQL)
        .bind((limit.as_millis() + IDLE_GRACE_MILLIS).to_string())
        .execute(conn)
        .await?;
    Ok(())
}

/// Gives PostgreSQL what is left of the limit for this transaction, in one round trip.
async fn limit(conn: &mut PgConnection, deadline: Instant) -> Result<(), CrdtError> {
    let left = deadline.saturating_duration_since(Instant::now());
    // Rounded up. The grace also keeps it above zero, which would mean no timeout.
    let millis = left.as_micros().div_ceil(1_000) + STATEMENT_GRACE_MILLIS;
    sqlx::query(LIMIT_SQL)
        .bind(millis.to_string())
        .bind((millis + IDLE_GRACE_MILLIS).to_string())
        .execute(conn)
        .await?;
    Ok(())
}

/// Merges what is pending under the head lock and inserts it (plan P6).
async fn merge_here(locked: &mut Locked<'_>) -> Result<Option<Box<MergePlan>>, VersionError> {
    let scope = locked.request.scope;
    let kind = locked.target.asset_kind;
    let head = prepare::head_of(locked.tx, scope.org_id, scope.asset_id)
        .await?
        .ok_or(VersionError::NotFound)?;
    let pending = state::pending_of(locked.store, locked.tx, scope.asset_id, kind, head).await?;
    let Some(merge) = pending else {
        return Ok(None);
    };
    let merging = locked
        .merging
        .insert(state::start_merge(locked.store, merge));
    let result = state::merged(merging).await;
    // A finished handle must not be waited for again.
    *locked.merging = None;
    let plan = result?;
    limit(locked.tx, locked.deadline).await?;
    commit::insert_merged(locked.tx, locked.store, &plan).await?;
    Ok(Some(Box::new(plan)))
}

/// The pins this restore adds, their blobs locked.
struct NewPins {
    /// For the version restored to.
    target: BlobStates,
    /// For the merged checkpoint.
    kept: BlobStates,
}

/// Releases and locks, in one step for both snapshots, the ready blobs they do not pin yet (plan
/// P2), before any pin is inserted or deleted (plan P9). The restore pins the version's blobs itself:
/// left to the worker, restoring to and fro could put that off until a blob is reclaimed.
async fn lock_blobs(
    conn: &mut PgConnection,
    store: &CrdtStore,
    org: Uuid,
    version: Uuid,
    target: &Target,
    merged: Option<&MergePlan>,
) -> Result<NewPins, CrdtError> {
    let existing = pins::pinned_blobs(conn, org, version).await?;
    let missing: BTreeSet<Uuid> = target.blob_ids.difference(&existing).copied().collect();
    let mut target = pins::classify(conn, org, &missing).await?;
    let mut kept = match merged {
        Some(plan) => pins::classify(conn, org, &plan.blob_ids).await?,
        None => BlobStates::default(),
    };
    let union: BTreeSet<Uuid> = target.ready.iter().chain(&kept.ready).copied().collect();
    let union: Vec<Uuid> = union.into_iter().collect();
    let present = pins::release_and_lock(conn, store.releaser.as_ref(), org, &union).await?;
    target.ready.retain(|id| present.contains(id));
    kept.ready.retain(|id| present.contains(id));
    Ok(NewPins { target, kept })
}

/// Keeps the merged state as a superseded version: pins its locked blobs and returns them.
async fn keep(
    tx: &mut Tx,
    plan: &MergePlan,
    blobs: &BlobStates,
) -> Result<BTreeSet<Uuid>, CrdtError> {
    let (org, asset, id) = (plan.org_id, plan.asset_id, plan.snapshot_id);
    pins::insert_pins(tx, org, asset, id, &blobs.ready).await?;
    sqlx::query(SUPERSEDE_SQL)
        .bind(org)
        .bind(asset)
        .bind(id)
        .bind(blobs.pending)
        .execute(&mut **tx)
        .await?;
    Ok(blobs.ready.iter().copied().collect())
}
