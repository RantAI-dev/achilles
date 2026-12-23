//! Restoring a kept version (plan items 17 to 24): the version becomes the live state under a new
//! generation, and the state it replaces stays as a version. Attempts 1 to 3 merge the pending updates
//! outside the write transaction and write only if the head still reads what they merged. The last one
//! takes the head lock first and merges under it, so a writer who keeps typing cannot hold a restore
//! off. The steps under the head lock are in `write`.

mod write;

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_db::begin_request;
use sqlx::{PgConnection, Postgres, Transaction};
use tokio::time::Instant;
use uuid::Uuid;

use super::{
    RestoreOutcome, Restored, UnsettledRestore, VersionError, VersionGuard, VersionScope, name,
    repin, state,
};
use crate::INITIAL_GENERATION;
use crate::compact::prepare::{self, HeadRead, READ_ONLY_SQL};
use crate::compact::{MergePlan, commit, steps};
use crate::error::CrdtError;
use crate::store::CrdtStore;

const ATTEMPTS: u32 = 4;

pub(super) const KEPT_SQL: &str = "SELECT 1 FROM crdt_snapshots \
     WHERE org_id = $1 AND asset_id = $2 AND id = $3 AND kind <> 'working'";

/// Waits for a restore that holds the head `FOR UPDATE`, and holds up no append.
const WAIT_FOR_HEAD_SQL: &str =
    "SELECT 1 FROM crdt_heads WHERE org_id = $1 AND asset_id = $2 FOR KEY SHARE";

const LANDED_SQL: &str = "SELECT EXISTS (SELECT 1 FROM outbox_events WHERE id = $1)";

type Tx = Transaction<'static, Postgres>;

/// What the caller asked for.
struct Request<'a> {
    scope: &'a VersionScope,
    version_id: Uuid,
    expected_generation: i64,
}

/// What is read of the version once. Its content never changes.
struct Target {
    asset_kind: AssetKind,
    /// The blobs its content names.
    blob_ids: BTreeSet<Uuid>,
}

/// What the read phase of one attempt saw.
struct Seen {
    head: HeadRead,
    /// The pending updates merged, when there are any.
    merged: Option<Box<MergePlan>>,
}

/// A written restore whose transaction is still open.
struct Ready {
    tx: Tx,
    restored: Restored,
    open: UnsettledRestore,
}

pub(super) async fn run(
    store: &CrdtStore,
    scope: &VersionScope,
    version_id: Uuid,
    expected_generation: i64,
    guard: &dyn VersionGuard,
) -> RestoreOutcome {
    let request = Request {
        scope,
        version_id,
        expected_generation,
    };
    match attempts(store, &request, guard).await {
        Ok(ready) => commit_restore(store, ready).await,
        Err(err) => RestoreOutcome::Refused(err),
    }
}

async fn attempts(
    store: &CrdtStore,
    request: &Request<'_>,
    guard: &dyn VersionGuard,
) -> Result<Ready, VersionError> {
    let target = load_target(store, request).await?;
    for attempt in 0..ATTEMPTS {
        if attempt > 0 {
            name::back_off(attempt).await;
        }
        let seen = if attempt + 1 < ATTEMPTS {
            Some(read(store, request, &target).await?)
        } else {
            None
        };
        if let Some(ready) = attempt_write(store, request, &target, seen, guard).await? {
            return Ok(ready);
        }
    }
    Err(VersionError::Contended)
}

/// The head, once the generation and then the version are found to be what the caller named (plan
/// item 18).
async fn checked_head(
    conn: &mut PgConnection,
    request: &Request<'_>,
) -> Result<HeadRead, VersionError> {
    let (org, asset) = (request.scope.org_id, request.scope.asset_id);
    let head = prepare::head_of(conn, org, asset).await?;
    let generation = head.map_or(INITIAL_GENERATION, |head| head.generation);
    if generation != request.expected_generation {
        return Err(VersionError::StaleGeneration);
    }
    let kept: Option<i32> = sqlx::query_scalar(KEPT_SQL)
        .bind(org)
        .bind(asset)
        .bind(request.version_id)
        .fetch_optional(conn)
        .await
        .map_err(CrdtError::from)?;
    head.filter(|_| kept.is_some())
        .ok_or(VersionError::NotFound)
}

pub(super) async fn begin_read(store: &CrdtStore) -> Result<Tx, CrdtError> {
    let mut tx = begin_request(&store.pool).await?;
    sqlx::query(READ_ONLY_SQL).execute(&mut *tx).await?;
    Ok(tx)
}

/// Loads and extracts the version before anything is written (plan item 19), so one that cannot be
/// read never becomes the head.
async fn load_target(store: &CrdtStore, request: &Request<'_>) -> Result<Target, VersionError> {
    let (asset_kind, bytes) = load_version(store, request).await?;
    let extractor = store
        .extractors
        .get(&asset_kind)
        .cloned()
        .ok_or(CrdtError::NoExtractor(asset_kind))?;
    let blob_ids = repin::extract_blobs(extractor, bytes).await?;
    Ok(Target {
        asset_kind,
        blob_ids,
    })
}

/// The asset's kind and the version's bytes, once it has passed the checks.
async fn load_version(
    store: &CrdtStore,
    request: &Request<'_>,
) -> Result<(AssetKind, Vec<u8>), VersionError> {
    let (org, asset) = (request.scope.org_id, request.scope.asset_id);
    // One snapshot for the check and the bytes, so a version thinned in between is not an error.
    let mut tx = begin_read(store).await?;
    let found = prepare::asset_of(&mut tx, asset).await?;
    let Some((_, asset_kind)) = found.filter(|(owner, _)| *owner == org) else {
        return Err(VersionError::NotFound);
    };
    checked_head(&mut tx, request).await?;
    let bytes = prepare::load_snapshot(&mut tx, store, org, request.version_id).await?;
    tx.commit().await.map_err(CrdtError::from)?;
    Ok((asset_kind, bytes))
}

/// The read phase of one attempt: the checks, then the merge outside any transaction (plan P3).
async fn read(
    store: &CrdtStore,
    request: &Request<'_>,
    target: &Target,
) -> Result<Seen, VersionError> {
    let (head, pending) = read_pending(store, request, target.asset_kind).await?;
    let merged = match pending {
        Some(merge) => Some(Box::new(
            state::merged(&mut state::start_merge(store, merge)).await?,
        )),
        None => None,
    };
    Ok(Seen { head, merged })
}

/// The checked head and what a merge of it needs, in one read-only transaction.
async fn read_pending(
    store: &CrdtStore,
    request: &Request<'_>,
    asset_kind: AssetKind,
) -> Result<(HeadRead, Option<state::Merge>), VersionError> {
    let mut tx = begin_read(store).await?;
    let head = checked_head(&mut tx, request).await?;
    let asset = request.scope.asset_id;
    let pending = state::pending_of(store, &mut tx, asset, asset_kind, head).await?;
    tx.commit().await.map_err(CrdtError::from)?;
    Ok((head, pending))
}

/// The write transaction of one attempt, up to its commit. `None` when the head no longer reads what
/// `seen` saw, and nothing was written. Work under the head lock ends at the limit (plan P10).
async fn attempt_write(
    store: &CrdtStore,
    request: &Request<'_>,
    target: &Target,
    seen: Option<Seen>,
    guard: &dyn VersionGuard,
) -> Result<Option<Ready>, VersionError> {
    let (org, asset) = (request.scope.org_id, request.scope.asset_id);
    let mut tx = begin_request(&store.pool).await.map_err(CrdtError::from)?;
    if !steps::lock_asset(&mut tx, org, asset).await? {
        return Err(VersionError::NotFound);
    }
    guard.check(&mut tx).await?;
    // Before the head lock, so the payload write holds up no append (plan P11).
    if let Some(plan) = seen.as_ref().and_then(|seen| seen.merged.as_deref()) {
        commit::insert_merged(&mut tx, store, plan).await?;
    }
    // PostgreSQL can grant the head lock and lose the connection before the server hears of it.
    write::limit_idle(&mut tx, store.config.restore_lock_limit).await?;
    let head = steps::lock_head(&mut tx, org, asset).await?;

    let deadline = Instant::now() + store.config.restore_lock_limit;
    let mut merging = None;
    let work = write::under_lock(
        write::Locked {
            tx: &mut tx,
            store,
            request,
            target,
            head,
            deadline,
            merging: &mut merging,
        },
        seen,
        guard,
    );
    let done = tokio::time::timeout_at(deadline, work).await;
    let over = Instant::now() >= deadline;
    match done {
        Ok(Ok(Some(written))) if !over => Ok(Some(Ready {
            tx,
            restored: written.restored,
            open: UnsettledRestore {
                org_id: org,
                asset_id: asset,
                generation: written.generation,
                outbox_id: written.outbox_id,
            },
        })),
        done => {
            // A statement cut off by the deadline may still be running. Its late 57014 would fail
            // the rollback although PostgreSQL has released the locks, so take that reply first.
            if done.is_err() {
                let _ = sqlx::Connection::ping(&mut *tx).await;
            }
            if let Err(err) = tx.rollback().await {
                tracing::warn!(asset_id = %asset, error = %err, "rolling back a restore failed");
            }
            // The merge holds the caller's merge permit until its thread ends.
            if let Some(merging) = merging.as_mut()
                && let Err(err) = state::merged(merging).await
            {
                tracing::warn!(asset_id = %asset, error = %err, "the abandoned merge failed");
            }
            match done {
                done if over => {
                    let cause = done.map(|result| result.err());
                    tracing::warn!(asset_id = %asset, ?cause, "a restore ran past its lock limit");
                    Err(VersionError::Contended)
                }
                Ok(Err(err)) if clears_on_retry(&err) => {
                    tracing::warn!(asset_id = %asset, error = %err, "a restore attempt is repeated");
                    Ok(None)
                }
                Ok(Err(err)) => Err(err),
                _ => Ok(None),
            }
        }
    }
}

/// Whether a rolled back attempt may just run again, as when PostgreSQL ended it to break a deadlock.
fn clears_on_retry(err: &VersionError) -> bool {
    match err {
        VersionError::Storage(CrdtError::Db(err)) => achilles_db::is_retryable_error(err),
        VersionError::Storage(CrdtError::Hook(err)) => err.is_retryable,
        _ => false,
    }
}

/// Commits, and asks what happened when the reply is lost (plan item 23).
async fn commit_restore(store: &CrdtStore, ready: Ready) -> RestoreOutcome {
    let Ready { tx, restored, open } = ready;
    let committed = match &store.commit_seam {
        Some(seam) => seam(tx).await,
        None => tx.commit().await,
    };
    let Err(lost) = committed else {
        commit::wake_outbox(store);
        return RestoreOutcome::Settled(Ok(restored));
    };
    tracing::warn!(asset_id = %open.asset_id, error = %lost, "the commit of a restore failed");
    match landed(store, &open).await {
        Ok(true) => RestoreOutcome::Settled(Ok(restored)),
        Ok(false) => RestoreOutcome::Settled(Err(CrdtError::from(lost).into())),
        Err(err) => {
            tracing::error!(asset_id = %open.asset_id, error = %err, "a restore is unsettled");
            RestoreOutcome::Unsettled(open)
        }
    }
}

/// Whether the restore's outbox row exists, asked once its transaction has ended.
pub(super) async fn landed(
    store: &CrdtStore,
    restore: &UnsettledRestore,
) -> Result<bool, CrdtError> {
    let mut tx = begin_request(&store.pool).await?;
    // No head row is no error: a purge deleted it.
    sqlx::query(WAIT_FOR_HEAD_SQL)
        .bind(restore.org_id)
        .bind(restore.asset_id)
        .fetch_optional(&mut *tx)
        .await?;
    let found: bool = sqlx::query_scalar(LANDED_SQL)
        .bind(restore.outbox_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.rollback().await?;
    if found {
        commit::wake_outbox(store);
    }
    Ok(found)
}
