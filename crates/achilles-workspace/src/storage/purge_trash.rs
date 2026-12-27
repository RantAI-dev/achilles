//! The hourly Trash purge job: every asset whose thirty days in Trash ran out, across all
//! organizations, one transaction per asset with the system actor. A session advisory lock
//! guards one whole pass, so two servers never purge together; the loser skips its pass. The
//! keyset moves past held and failed assets alike, so neither blocks the rest of the pass; a
//! failed asset is left for the next pass.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_core::workspace_hooks::HookActor;
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use super::STORAGE_RECONCILE_UNLOCK_TIMEOUT;
use crate::WorkspaceHooks;
use crate::assets::purge::{PurgeOutcome, PurgeReason, purge_committed};
use crate::error::WorkspaceError;

/// How often the server purges expired Trash: once an hour.
pub const PURGE_TRASH_INTERVAL: Duration = Duration::from_secs(3_600);

/// How long the loop waits after boot before its first pass: five minutes.
pub const PURGE_TRASH_FIRST_DELAY: Duration = Duration::from_secs(300);

/// How long the loop waits after a failed pass before the next one: 15 minutes, so a database
/// outage that clears soon does not lose a whole hour of purging.
const PURGE_TRASH_RETRY_DELAY: Duration = Duration::from_secs(900);

/// Due assets read per keyset page.
const PURGE_TRASH_PAGE_SIZE: usize = 100;

/// One page of due Trash assets in `(purge_at, id)` keyset order. The cursor bound is a
/// plain row comparison with no `IS NULL` alternative: wrapped in an `OR`, the planner
/// keeps it out of the index condition under a generic plan and filters rows the index
/// scan walks past on every page. The first page binds `-infinity` and the nil uuid, so
/// the bound admits every due row and stays an index condition from the start.
pub const PURGE_TRASH_PAGE_SQL: &str = "SELECT org_id, id, \
     to_char(purge_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
     FROM workspace_assets \
     WHERE trashed_at IS NOT NULL AND purge_at <= now() \
       AND (purge_at, id) > ($1::timestamptz, $2::uuid) \
     ORDER BY purge_at, id LIMIT $3";

/// The session advisory lock one whole pass takes.
const PURGE_TRASH_LOCK_NAME: &str = "achilles_purge_trash";

/// What one pass did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PurgeTrashReport {
    pub purged: usize,
    pub held: usize,
    pub failed: usize,
}

/// Runs one pass over every due trashed asset under a session advisory try-lock. When another
/// server holds the lock the pass is skipped and a zero report is returned. A failure to list
/// the due assets is returned as an error after the lock is released.
pub async fn run_purge_trash_once(
    pool: &PgPool,
    hooks: &WorkspaceHooks,
    page_size: usize,
) -> Result<PurgeTrashReport, WorkspaceError> {
    let started = Instant::now();
    // Detach the lock session from the pool so cancelling or dropping this future closes the
    // TCP connection at once instead of returning a locked session to the pool.
    let mut lock_conn: PgConnection = pool.acquire().await?.detach();
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
        .bind(PURGE_TRASH_LOCK_NAME)
        .fetch_one(&mut lock_conn)
        .await?;
    if !acquired {
        tracing::debug!("workspace purge_trash pass skipped: another pass holds the advisory lock");
        let _ = lock_conn.close().await;
        return Ok(PurgeTrashReport::default());
    }
    let result = purge_due_assets(pool, hooks, page_size).await;
    // Bound the release, unlock and close together, as the reconcile pass does: when the
    // limit ends, dropping the lock connection closes its socket.
    match tokio::time::timeout(STORAGE_RECONCILE_UNLOCK_TIMEOUT, async {
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind(PURGE_TRASH_LOCK_NAME)
            .execute(&mut lock_conn)
            .await?;
        lock_conn.close().await
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "failed to release purge_trash advisory lock");
        }
        Err(_elapsed) => {
            tracing::warn!(
                timeout_secs = STORAGE_RECONCILE_UNLOCK_TIMEOUT.as_secs(),
                "purge_trash advisory lock release timed out"
            );
        }
    }
    let report = result?;
    tracing::info!(
        purged = report.purged,
        held = report.held,
        failed = report.failed,
        duration_ms = elapsed_ms(started),
        "workspace purge_trash pass finished"
    );
    Ok(report)
}

/// Every due asset in `(purge_at, id)` keyset order, `page_size` at a time. The cursor moves
/// past each row whatever its outcome, so a held or failing asset never blocks later ones.
async fn purge_due_assets(
    pool: &PgPool,
    hooks: &WorkspaceHooks,
    page_size: usize,
) -> Result<PurgeTrashReport, WorkspaceError> {
    let limit = i64::try_from(page_size).unwrap_or(i64::MAX);
    let mut report = PurgeTrashReport::default();
    let mut cursor: Option<(String, Uuid)> = None;
    loop {
        let (after_at, after_id) = match &cursor {
            Some((at, id)) => (at.clone(), *id),
            None => ("-infinity".to_owned(), Uuid::nil()),
        };
        let rows: Vec<(Uuid, Uuid, String)> = sqlx::query_as(PURGE_TRASH_PAGE_SQL)
            .bind(after_at)
            .bind(after_id)
            .bind(limit)
            .fetch_all(pool)
            .await?;
        let Some(last) = rows.last() else {
            break;
        };
        for (org_id, asset_id, _purge_at) in &rows {
            match purge_committed(
                pool,
                hooks,
                *org_id,
                *asset_id,
                &HookActor::system(),
                PurgeReason::Expired,
            )
            .await
            {
                Ok(PurgeOutcome::Purged { .. }) => report.purged += 1,
                Ok(PurgeOutcome::Held) => report.held += 1,
                // The last two cannot occur here: the sweep belongs to no Empty Trash call.
                Ok(
                    PurgeOutcome::NotTrashed
                    | PurgeOutcome::Gone
                    | PurgeOutcome::AlreadySummarized
                    | PurgeOutcome::PastDeadline,
                ) => {}
                Err(err) => {
                    report.failed += 1;
                    tracing::warn!(
                        metric = "workspace_trash_purge_failed",
                        %org_id,
                        asset_id = %asset_id,
                        count = 1,
                        error = %err,
                        "workspace trash purge failed for an asset"
                    );
                }
            }
        }
        cursor = Some((last.2.clone(), last.1));
        if rows.len() < page_size {
            break;
        }
    }
    Ok(report)
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Runs [`run_purge_trash_once`] on a timer until `shutdown` signals: the first pass waits
/// `first_delay`, then a pass runs every `interval`. A failed pass waits the retry delay
/// (or the interval, when shorter) instead of the interval.
pub async fn run_purge_trash_loop(
    pool: PgPool,
    hooks: Arc<WorkspaceHooks>,
    first_delay: Duration,
    interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::select! {
        biased;
        () = wait_for_shutdown(&mut shutdown) => return,
        () = tokio::time::sleep(first_delay) => {}
    }
    loop {
        let mut failed = false;
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            res = run_purge_trash_once(&pool, &hooks, PURGE_TRASH_PAGE_SIZE) => {
                if let Err(err) = res {
                    failed = true;
                    tracing::warn!(error = %err, "workspace purge_trash pass failed");
                }
            }
        }
        let wait = if failed {
            PURGE_TRASH_RETRY_DELAY.min(interval)
        } else {
            interval
        };
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            () = tokio::time::sleep(wait) => {}
        }
    }
}

/// Resolves when `shutdown` is `true` or its sender is gone.
pub(crate) async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}
