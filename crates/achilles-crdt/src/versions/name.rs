//! Naming a kept version and naming the live state (plan items 9 to 16). Every write locks in the
//! order of plan P1: organization and asset, the guard's check, the head, then the snapshot.

use std::time::Duration;

use achilles_db::begin_request;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use super::state::{self, Content, LiveState};
use super::{Version, VersionChange, VersionError, VersionGuard, VersionScope, list};
use crate::append::ensure_head;
use crate::codec;
use crate::compact::steps::{self, HeadLock, HeadMove};
use crate::compact::{commit, pins, prepare};
use crate::error::CrdtError;
use crate::snapshot::{SnapshotMeta, StorageBackend, snapshot_meta};
use crate::store::CrdtStore;

/// How often naming the live state reads again after the head moved under it.
const ATTEMPTS: u32 = 4;

const LOCK_VERSION_SQL: &str = "SELECT kind, generation FROM crdt_snapshots \
     WHERE org_id = $1 AND asset_id = $2 AND id = $3 FOR UPDATE";

const SET_NAME_SQL: &str = "UPDATE crdt_snapshots SET kind = 'named', name = $4, named_by = $5, \
     updated_at = now() WHERE org_id = $1 AND asset_id = $2 AND id = $3";

type Tx = Transaction<'static, Postgres>;

/// Gives a kept version a name (plan items 10 and 11). Content and head pointer stay.
pub(super) async fn rename(
    store: &CrdtStore,
    scope: &VersionScope,
    version_id: Uuid,
    name: &str,
    guard: &dyn VersionGuard,
) -> Result<Version, VersionError> {
    let mut tx = begin(store, scope, guard).await?;
    let (org, asset) = (scope.org_id, scope.asset_id);
    // No snapshot row is locked before its head.
    let Some(head) = steps::lock_head(&mut tx, org, asset).await? else {
        return Err(VersionError::NotFound);
    };
    match lock_version(&mut tx, scope, version_id).await? {
        Some((kind, _)) if kind != "working" => {}
        _ => return Err(VersionError::NotFound),
    }
    set_name(&mut tx, scope, version_id, name).await?;
    if head.current_snapshot_id == Some(version_id) && head.last_seq == head.compacted_seq {
        steps::clear_dirty(&mut tx, org, asset).await?;
    }
    finish(tx, scope, version_id, name, guard).await
}

/// Keeps the live state under a name (plan items 12 to 16). Nothing merges under the head lock, so a
/// head that moved since the read makes the whole call read again.
pub(super) async fn live_state(
    store: &CrdtStore,
    scope: &VersionScope,
    name: &str,
    guard: &dyn VersionGuard,
) -> Result<Version, VersionError> {
    for attempt in 0..ATTEMPTS {
        if attempt > 0 {
            back_off(attempt).await;
        }
        let read = state::read(store, scope).await?;
        if let Some(version) = keep(store, scope, name, guard, &read).await? {
            return Ok(version);
        }
    }
    Err(VersionError::Contended)
}

/// The write phase. `None` when the head no longer reads what `read` saw, and nothing was written.
async fn keep(
    store: &CrdtStore,
    scope: &VersionScope,
    name: &str,
    guard: &dyn VersionGuard,
    read: &LiveState,
) -> Result<Option<Version>, VersionError> {
    let (org, asset) = (scope.org_id, scope.asset_id);
    let mut tx = begin(store, scope, guard).await?;
    // Before the head lock, so the payload write does not hold up appends.
    if let Content::Merged(plan) = &read.content {
        commit::insert_merged(&mut tx, store, plan).await?;
    }
    if read.headless {
        ensure_head(&mut tx, org, asset)
            .await
            .map_err(CrdtError::from)?;
    }
    let Some(head) = steps::lock_head(&mut tx, org, asset).await? else {
        return Err(VersionError::NotFound);
    };
    // Updates that arrive after a merge stay pending. A read that merged nothing must not miss one.
    let missed = !matches!(read.content, Content::Merged(_)) && head.last_seq != head.compacted_seq;
    if missed || !head.reads(read.generation, read.compacted_seq, read.current) {
        tx.rollback().await.map_err(CrdtError::from)?;
        return Ok(None);
    }

    let id = match &read.content {
        Content::Merged(plan) => {
            commit::apply_merged(&mut tx, store, plan, "named").await?;
            set_name(&mut tx, scope, plan.snapshot_id, name).await?;
            plan.snapshot_id
        }
        Content::Blank(stored) => {
            let id = insert_named(&mut tx, store, scope, &head, stored, name).await?;
            point_at(&mut tx, scope, &head, id).await?;
            id
        }
        Content::Settled(current) => {
            name_settled(&mut tx, store, scope, &head, *current, name).await?
        }
    };
    let version = finish(tx, scope, id, name, guard).await?;
    if matches!(read.content, Content::Merged(_)) {
        commit::wake_outbox(store);
    }
    Ok(Some(version))
}

/// Names the head's snapshot in place, or a copy of it when its name or generation must stay as
/// they are (plan items 13 and 14). The row is judged by what it reads now, not at the read phase.
async fn name_settled(
    tx: &mut Tx,
    store: &CrdtStore,
    scope: &VersionScope,
    head: &HeadLock,
    current: Uuid,
    name: &str,
) -> Result<Uuid, VersionError> {
    let (org, asset) = (scope.org_id, scope.asset_id);
    let (kind, generation) = lock_version(tx, scope, current)
        .await?
        .ok_or(CrdtError::SnapshotUnavailable)?;
    if kind == "working" || (kind == "checkpoint" && generation == head.generation) {
        set_name(tx, scope, current, name).await?;
        steps::stamp_checkpoint(tx, org, asset).await?;
        return Ok(current);
    }

    let meta = snapshot_meta(tx, org, current).await?;
    let stored = store.snapshots.get(tx, &meta).await?;
    let id = insert_named(tx, store, scope, head, &stored, name).await?;
    point_at(tx, scope, head, id).await?;
    let pinned: Vec<Uuid> = pins::pinned_blobs(tx, org, current)
        .await?
        .into_iter()
        .collect();
    pins::release_and_pin(tx, store.releaser.as_ref(), org, asset, id, &pinned).await?;
    Ok(id)
}

/// Inserts `stored` as a new named `pg` snapshot of the head's generation and compacted seq.
async fn insert_named(
    tx: &mut Tx,
    store: &CrdtStore,
    scope: &VersionScope,
    head: &HeadLock,
    stored: &[u8],
    name: &str,
) -> Result<Uuid, CrdtError> {
    let meta = SnapshotMeta {
        id: Uuid::now_v7(),
        org_id: scope.org_id,
        asset_id: scope.asset_id,
        size_bytes: prepare::to_i64(stored.len()),
        sha256: codec::digest(stored),
        storage_backend: StorageBackend::Pg,
        storage_key: None,
    };
    steps::insert_snapshot(
        tx,
        store.snapshots.as_ref(),
        &meta,
        "checkpoint",
        head.generation,
        head.compacted_seq,
        stored,
    )
    .await?;
    set_name(tx, scope, meta.id, name).await?;
    Ok(meta.id)
}

/// Moves the head to a snapshot of the content it already shows.
async fn point_at(
    tx: &mut Tx,
    scope: &VersionScope,
    head: &HeadLock,
    snapshot_id: Uuid,
) -> Result<(), CrdtError> {
    let to = HeadMove {
        snapshot_id,
        compacted_seq: head.compacted_seq,
        merged_count: 0,
        merged_bytes: 0,
        checkpoint: true,
        pins_incomplete: head.pins_incomplete,
    };
    steps::move_head(tx, scope.org_id, scope.asset_id, &to).await
}

/// Opens a write: the organization and asset locks, then the guard's check.
async fn begin(
    store: &CrdtStore,
    scope: &VersionScope,
    guard: &dyn VersionGuard,
) -> Result<Tx, VersionError> {
    let mut tx = begin_request(&store.pool).await.map_err(CrdtError::from)?;
    if !steps::lock_asset(&mut tx, scope.org_id, scope.asset_id).await? {
        return Err(VersionError::NotFound);
    }
    guard.check(&mut tx).await?;
    Ok(tx)
}

/// Reads the version back, records the change and commits.
async fn finish(
    mut tx: Tx,
    scope: &VersionScope,
    version_id: Uuid,
    name: &str,
    guard: &dyn VersionGuard,
) -> Result<Version, VersionError> {
    let version = list::one(&mut tx, scope.org_id, scope.asset_id, version_id).await?;
    let change = VersionChange::Named {
        version_id,
        name: name.to_owned(),
    };
    guard.record(&mut tx, &change).await?;
    tx.commit().await.map_err(CrdtError::from)?;
    Ok(version)
}

/// Locks one snapshot of the document and reads its kind and generation.
pub(super) async fn lock_version(
    tx: &mut Tx,
    scope: &VersionScope,
    id: Uuid,
) -> Result<Option<(String, i64)>, CrdtError> {
    Ok(sqlx::query_as(LOCK_VERSION_SQL)
        .bind(scope.org_id)
        .bind(scope.asset_id)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?)
}

async fn set_name(
    tx: &mut Tx,
    scope: &VersionScope,
    id: Uuid,
    name: &str,
) -> Result<(), CrdtError> {
    sqlx::query(SET_NAME_SQL)
        .bind(scope.org_id)
        .bind(scope.asset_id)
        .bind(id)
        .bind(name)
        .bind(scope.actor_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Waits before attempt `attempt` of a write that found the head moved.
pub(super) async fn back_off(attempt: u32) {
    // The low bits of a v7 id are random.
    let entropy = Uuid::now_v7().as_u64_pair().1;
    tokio::time::sleep(retry_wait(attempt, entropy)).await;
}

/// A short random wait that widens with each attempt, so two callers do not collide again.
fn retry_wait(attempt: u32, entropy: u64) -> Duration {
    let spread = 20 * u64::from(attempt.max(1));
    Duration::from_millis(5 + entropy % spread)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_retry_wait_stays_short_and_widens_with_each_attempt() {
        for (attempt, most) in [(1, 24), (2, 44), (3, 64)] {
            let spread = u64::from(attempt) * 20;
            assert_eq!(retry_wait(attempt, 0), Duration::from_millis(5));
            assert_eq!(retry_wait(attempt, spread - 1), Duration::from_millis(most));
            assert!(retry_wait(attempt, u64::MAX) <= Duration::from_millis(most));
        }
    }
}
