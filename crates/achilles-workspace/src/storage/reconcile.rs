//! The daily storage reconciliation (W4-2c Behaviours 12 to 14, Decisions 10, 12 and 13).
//!
//! `workspace_org_storage` and `workspace_blob_refs` are derived from `workspace_file_versions`,
//! `workspace_assets` and `workspace_upload_reservations`. The writers keep them in step under the
//! org row lock (Decision 13). This pass rebuilds them from those rows, so a missed write or a hand
//! edit lasts at most one day. The loop waits an hour after boot before its first pass, so a restart
//! stays quiet beside the boot traffic. Each org is one request transaction, so the request
//! `lock_timeout` applies. Every reclaim goes through `achilles_blobs::schedule_blob_reclaim`
//! (Decision 10).
//!
//! The loop needs no object storage, so the server runs it whether or not S3 is configured. A
//! session advisory lock guards one whole pass, so two servers never run one at the same time; the
//! loser skips its pass.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use achilles_blobs::schedule_blob_reclaim;
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use super::failure::{invariant, is_retryable_error};
use super::ledger::{OrgStorage, lock_row};
use super::prune::prune_expired;
use crate::error::WorkspaceError;

/// How often the server reconciles every organization: once a day.
pub const STORAGE_RECONCILE_INTERVAL: Duration = Duration::from_secs(86_400);

/// How long the loop waits after boot before its first pass: one hour, so a restart stays quiet
/// beside the boot traffic, and a deployment that restarts daily still reconciles.
pub const STORAGE_RECONCILE_FIRST_DELAY: Duration = Duration::from_secs(3_600);

/// How long the loop waits after a failed pass before the next one: 15 minutes, so a database
/// outage that clears soon after does not lose a whole day of reconciliation.
pub const STORAGE_RECONCILE_RETRY_DELAY: Duration = Duration::from_secs(900);

/// How long releasing the pass's advisory lock may take: five seconds, like the request
/// transaction's `lock_timeout`. A hung release must not hold the loop hostage; when the limit
/// ends, dropping the lock connection closes its socket. PostgreSQL frees the lock once it sees the
/// close, which on a half-open connection waits for TCP keepalive.
pub const STORAGE_RECONCILE_UNLOCK_TIMEOUT: Duration = Duration::from_secs(5);

/// Organizations read per keyset page by [`run_storage_reconcile_loop`].
const RECONCILE_PAGE_SIZE: usize = 100;

/// The foreign key from `workspace_org_storage` to `organizations`, as PostgreSQL names it. It
/// refuses the ledger row of an organization deleted after the pass read it.
const ORG_STORAGE_ORG_FOREIGN_KEY: &str = "workspace_org_storage_org_id_fkey";

/// The session advisory lock one whole pass takes, so two servers never walk the organizations
/// together and wait on each other's locks.
const STORAGE_RECONCILE_LOCK_NAME: &str = "achilles_storage_reconcile";

/// The counters a pass found stored, and the counters the rows give.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LedgerCorrection {
    /// What the ledger held once its expired reservations were pruned. Its `reserved_bytes` can
    /// be negative when the counter was lower than the pruned reservations.
    pub stored: OrgStorage,
    /// What the file versions, the reservations and the blob sizes give.
    pub correct: OrgStorage,
}

/// What one pass repaired. Empty when the ledger already agreed with the rows.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReconcileOutcome {
    /// The three counters, when any of them differed.
    pub ledger: Option<LedgerCorrection>,
    /// Blobs that got a refs row.
    pub refs_added: Vec<Uuid>,
    /// Blobs whose refs row held other counts or another size.
    pub refs_changed: Vec<Uuid>,
    /// Blobs whose refs row had no version behind it. Each got a `blob.reclaim`.
    pub refs_deleted: Vec<Uuid>,
}

impl ReconcileOutcome {
    /// Whether the pass repaired anything.
    #[must_use]
    pub fn has_drift(&self) -> bool {
        self.ledger.is_some()
            || !self.refs_added.is_empty()
            || !self.refs_changed.is_empty()
            || !self.refs_deleted.is_empty()
    }
}

/// The refs row one blob should have.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RefRow {
    size_bytes: i64,
    live: i32,
    trashed: i32,
}

/// Rebuilds one org's ledger and refs rows from its file versions and reservations, in one request
/// transaction, and returns what it repaired. Drift emits one `warn!` for the org; no drift emits
/// nothing at the default level.
pub async fn reconcile_org(
    pool: &PgPool,
    org_id: Uuid,
) -> Result<ReconcileOutcome, WorkspaceError> {
    let started = Instant::now();
    let mut tx = achilles_db::begin_request(pool).await?;
    let outcome = reconcile_in(&mut tx, org_id).await?;
    tx.commit().await?;
    tracing::debug!(%org_id, duration_ms = elapsed_ms(started), "storage reconcile finished");
    if outcome.has_drift() {
        log_drift(org_id, &outcome);
    }
    Ok(outcome)
}

/// One org's pass. The first statement takes the org row, so no ledger writer runs beside it.
async fn reconcile_in(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<ReconcileOutcome, WorkspaceError> {
    let locked = lock_row(conn, org_id).await?;
    // prune_expired subtracts the expired reservations from reserved_bytes and logs a clamp when the
    // counter cannot cover them. The pass reports drift itself, once, so it first sets a drifted
    // counter to the sum of every reservation; a clean org's row is not written at all.
    if reserved_sum(conn, org_id).await? != locked.reserved_bytes {
        sqlx::query(
            "UPDATE workspace_org_storage SET reserved_bytes = \
             (SELECT COALESCE(SUM(size_bytes), 0) FROM workspace_upload_reservations WHERE org_id = $1) \
             WHERE org_id = $1",
        )
        .bind(org_id)
        .execute(&mut *conn)
        .await?;
    }
    let pruned = prune_expired(conn, org_id).await?;
    let stored = OrgStorage {
        reserved_bytes: locked.reserved_bytes.saturating_sub(pruned.released_bytes),
        ..locked
    };

    let refs = stored_refs(conn, org_id).await?;
    let mut wanted = wanted_refs(conn, org_id).await?;
    let (active_blob_bytes, trashed_blob_bytes) = partition(&wanted)?;
    let correct = OrgStorage {
        active_blob_bytes,
        trashed_blob_bytes,
        reserved_bytes: reserved_sum(conn, org_id).await?,
    };

    let mut outcome = ReconcileOutcome::default();
    for (blob_id, stored_ref) in refs {
        match wanted.remove(&blob_id) {
            None => {
                sqlx::query("DELETE FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = $2")
                    .bind(org_id)
                    .bind(blob_id)
                    .execute(&mut *conn)
                    .await?;
                schedule_blob_reclaim(conn, org_id, blob_id).await?;
                outcome.refs_deleted.push(blob_id);
            }
            Some(want) if want != stored_ref => {
                write_refs_row(conn, org_id, blob_id, want).await?;
                outcome.refs_changed.push(blob_id);
            }
            Some(_) => {}
        }
    }
    for (blob_id, want) in wanted {
        write_refs_row(conn, org_id, blob_id, want).await?;
        outcome.refs_added.push(blob_id);
    }

    if correct != stored {
        sqlx::query(
            "UPDATE workspace_org_storage \
             SET active_blob_bytes = $2, trashed_blob_bytes = $3, reserved_bytes = $4, \
                 updated_at = now() \
             WHERE org_id = $1",
        )
        .bind(org_id)
        .bind(correct.active_blob_bytes)
        .bind(correct.trashed_blob_bytes)
        .bind(correct.reserved_bytes)
        .execute(&mut *conn)
        .await?;
        outcome.ledger = Some(LedgerCorrection { stored, correct });
    }
    Ok(outcome)
}

/// The refs rows as stored, by blob, locked `FOR UPDATE` for the rest of the transaction.
async fn stored_refs(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<Vec<(Uuid, RefRow)>, WorkspaceError> {
    let rows: Vec<(Uuid, i64, i32, i32)> = sqlx::query_as(
        "SELECT blob_id, size_bytes, live_ref_count, trashed_ref_count \
         FROM workspace_blob_refs WHERE org_id = $1 ORDER BY blob_id FOR UPDATE",
    )
    .bind(org_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(blob_id, size_bytes, live, trashed)| {
            (
                blob_id,
                RefRow {
                    size_bytes,
                    live,
                    trashed,
                },
            )
        })
        .collect())
}

/// Every blob a file version names, as `blob_id` or as its thumbnail, with the versions of
/// untrashed assets counted live and the versions of trashed assets counted trashed.
const WANTED_REFS_SQL: &str = "\
    WITH refs AS ( \
        SELECT v.blob_id, a.trashed_at \
        FROM workspace_file_versions v \
        JOIN workspace_assets a ON a.org_id = v.org_id AND a.id = v.asset_id \
        WHERE v.org_id = $1 \
        UNION ALL \
        SELECT v.thumbnail_blob_id, a.trashed_at \
        FROM workspace_file_versions v \
        JOIN workspace_assets a ON a.org_id = v.org_id AND a.id = v.asset_id \
        WHERE v.org_id = $1 AND v.thumbnail_blob_id IS NOT NULL \
    ) \
    SELECT r.blob_id, b.size, \
        COUNT(*) FILTER (WHERE r.trashed_at IS NULL), \
        COUNT(*) FILTER (WHERE r.trashed_at IS NOT NULL) \
    FROM refs r \
    JOIN blobs b ON b.org_id = $1 AND b.id = r.blob_id \
    GROUP BY r.blob_id, b.size";

/// The refs rows the file versions give, by blob.
async fn wanted_refs(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<BTreeMap<Uuid, RefRow>, WorkspaceError> {
    let rows: Vec<(Uuid, i64, i64, i64)> = sqlx::query_as(WANTED_REFS_SQL)
        .bind(org_id)
        .fetch_all(&mut *conn)
        .await?;
    rows.into_iter()
        .map(|(blob_id, size_bytes, live, trashed)| {
            Ok((
                blob_id,
                RefRow {
                    size_bytes,
                    live: count(live)?,
                    trashed: count(trashed)?,
                },
            ))
        })
        .collect()
}

/// The active and trashed bytes the refs rows give. A blob with a live version counts in active
/// only; a blob with only trashed versions counts in trashed.
fn partition(wanted: &BTreeMap<Uuid, RefRow>) -> Result<(i64, i64), WorkspaceError> {
    let mut active = 0_i64;
    let mut trashed = 0_i64;
    for row in wanted.values() {
        if row.live > 0 {
            active = add(active, row.size_bytes)?;
        } else if row.trashed > 0 {
            trashed = add(trashed, row.size_bytes)?;
        }
    }
    Ok((active, trashed))
}

/// The bytes of every reservation that is still unexpired after the prune.
async fn reserved_sum(conn: &mut PgConnection, org_id: Uuid) -> Result<i64, WorkspaceError> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint \
         FROM workspace_upload_reservations WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(total)
}

/// Creates or overwrites one refs row.
async fn write_refs_row(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
    row: RefRow,
) -> Result<(), WorkspaceError> {
    sqlx::query(
        "INSERT INTO workspace_blob_refs \
         (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (org_id, blob_id) DO UPDATE \
         SET size_bytes = EXCLUDED.size_bytes, \
             live_ref_count = EXCLUDED.live_ref_count, \
             trashed_ref_count = EXCLUDED.trashed_ref_count, \
             updated_at = now()",
    )
    .bind(org_id)
    .bind(blob_id)
    .bind(row.size_bytes)
    .bind(row.live)
    .bind(row.trashed)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

fn count(value: i64) -> Result<i32, WorkspaceError> {
    i32::try_from(value).map_err(|_| WorkspaceError::Hook(invariant("a reference count overflows")))
}

fn add(total: i64, bytes: i64) -> Result<i64, WorkspaceError> {
    total
        .checked_add(bytes)
        .ok_or_else(|| WorkspaceError::Hook(invariant("the org storage total overflows")))
}

/// The one drift event of an org: the counter deltas and how many refs rows changed.
fn log_drift(org_id: Uuid, outcome: &ReconcileOutcome) {
    let (active_delta, trashed_delta, reserved_delta) =
        outcome.ledger.map_or((0, 0, 0), |correction| {
            (
                correction
                    .correct
                    .active_blob_bytes
                    .saturating_sub(correction.stored.active_blob_bytes),
                correction
                    .correct
                    .trashed_blob_bytes
                    .saturating_sub(correction.stored.trashed_blob_bytes),
                correction
                    .correct
                    .reserved_bytes
                    .saturating_sub(correction.stored.reserved_bytes),
            )
        });
    tracing::warn!(
        metric = "workspace_storage_drift",
        %org_id,
        active_blob_bytes_delta = active_delta,
        trashed_blob_bytes_delta = trashed_delta,
        reserved_bytes_delta = reserved_delta,
        refs_added = outcome.refs_added.len(),
        refs_changed = outcome.refs_changed.len(),
        refs_deleted = outcome.refs_deleted.len(),
        "storage ledger drift repaired"
    );
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Runs [`reconcile_org`] for every organization on a timer until `shutdown` signals. The first
/// pass waits `first_delay`, then a pass runs every `interval`. A failing organization is logged,
/// and the other organizations still run. A pass counts as failed only when an organization fails
/// with a retryable error. A failed pass waits [`STORAGE_RECONCILE_RETRY_DELAY`] (or the interval,
/// when that is shorter) instead of the interval.
pub async fn run_storage_reconcile_loop(
    pool: PgPool,
    first_delay: Duration,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    run_storage_reconcile_loop_with_page_size(
        pool,
        first_delay,
        interval,
        RECONCILE_PAGE_SIZE,
        STORAGE_RECONCILE_RETRY_DELAY,
        shutdown,
    )
    .await;
}

/// [`run_storage_reconcile_loop`] with the keyset page size and the failed-pass retry delay
/// given, so a test can cross a page boundary with a few organizations and retry quickly.
pub async fn run_storage_reconcile_loop_with_page_size(
    pool: PgPool,
    first_delay: Duration,
    interval: Duration,
    page_size: usize,
    retry_delay: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    tokio::select! {
        biased;
        () = wait_for_shutdown(&mut shutdown) => return,
        () = tokio::time::sleep(first_delay) => {}
    }
    loop {
        // Racing the shutdown against the pass lets a mid-pass signal cancel it: cancelling drops
        // the pass's detached lock connection, closing its TCP session. PostgreSQL frees the
        // advisory lock once it sees the close, which on a half-open connection waits for TCP
        // keepalive.
        let mut failed = false;
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            res = run_storage_reconcile_once_with_page_size(&pool, page_size) => {
                if let Err(err) = res {
                    failed = true;
                    tracing::warn!(error = %err, "storage reconcile pass failed");
                }
            }
        }
        let wait = if failed {
            retry_delay.min(interval)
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

/// Runs one pass over every organization under a session advisory lock, and returns whether the
/// pass ran. When another server holds the lock the pass is skipped and `false` is returned. A
/// failure to list the organizations, or a retryable failure to reconcile one of them, is returned
/// as an error after the lock is released.
pub async fn run_storage_reconcile_once(pool: &PgPool) -> Result<bool, WorkspaceError> {
    run_storage_reconcile_once_with_page_size(pool, RECONCILE_PAGE_SIZE).await
}

/// [`run_storage_reconcile_once`] with the keyset page size given, so the loop variant can cross a
/// page boundary with a few organizations in a test.
async fn run_storage_reconcile_once_with_page_size(
    pool: &PgPool,
    page_size: usize,
) -> Result<bool, WorkspaceError> {
    // Detach the lock session from the pool so cancelling or dropping this future closes the TCP
    // connection at once instead of returning a locked session to the pool.
    let mut lock_conn = pool.acquire().await?.detach();
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
        .bind(STORAGE_RECONCILE_LOCK_NAME)
        .fetch_one(&mut lock_conn)
        .await?;

    if !acquired {
        tracing::debug!("storage reconcile skipped: another pass holds the advisory lock");
        let _ = lock_conn.close().await;
        return Ok(false);
    }

    let result = reconcile_all_orgs(pool, page_size).await;

    // Bound the release, unlock and close together. When the limit ends, the future is dropped,
    // which drops `lock_conn` and closes its socket. PostgreSQL frees the advisory lock once it
    // sees the close, which on a half-open connection waits for TCP keepalive.
    match tokio::time::timeout(STORAGE_RECONCILE_UNLOCK_TIMEOUT, async {
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind(STORAGE_RECONCILE_LOCK_NAME)
            .execute(&mut lock_conn)
            .await?;
        lock_conn.close().await
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "failed to release storage reconcile advisory lock");
        }
        Err(_elapsed) => {
            tracing::warn!(
                timeout_secs = STORAGE_RECONCILE_UNLOCK_TIMEOUT.as_secs(),
                "storage reconcile advisory lock release timed out"
            );
        }
    }

    result?;
    Ok(true)
}

/// Whether a failed organization is worth a fast retry. A refusal of the data, such as a storage
/// invariant that does not hold, stays broken, so it keeps the daily schedule. Everything else may
/// clear on its own, such as a deadlock, a failover, a statement timeout or a lost connection, so
/// it retries soon.
fn is_retryable(err: &WorkspaceError) -> bool {
    match err {
        WorkspaceError::Hook(cause) => cause.is_retryable,
        WorkspaceError::Database(cause) => is_retryable_error(cause),
        _ => true,
    }
}

/// Whether `err` is the organization foreign key refusing the ledger row: the organization was
/// deleted after the pass read it. No later pass finds it either, so there is nothing to retry.
fn is_deleted_org(err: &WorkspaceError) -> bool {
    matches!(
        err,
        WorkspaceError::Database(sqlx::Error::Database(db))
            if db.code().as_deref() == Some("23503")
                && db.constraint() == Some(ORG_STORAGE_ORG_FOREIGN_KEY)
    )
}

/// One pass over every organization, in id order, `page_size` organizations at a time. A failure
/// to list the organizations fails the pass at once. A failing organization is logged and skipped
/// so the rest still run. The first retryable failure is returned at the end, so a pass that hit
/// one counts as failed and the loop retries it soon. A permanent failure is logged and the pass
/// keeps its daily schedule. An organization deleted during the pass is a warning, not an error.
async fn reconcile_all_orgs(pool: &PgPool, page_size: usize) -> Result<(), WorkspaceError> {
    let limit = i64::try_from(page_size).unwrap_or(i64::MAX);
    let mut after = Uuid::nil();
    let mut first_retryable: Option<WorkspaceError> = None;
    loop {
        let page: Vec<Uuid> =
            sqlx::query_scalar("SELECT id FROM organizations WHERE id > $1 ORDER BY id LIMIT $2")
                .bind(after)
                .bind(limit)
                .fetch_all(pool)
                .await?;
        let Some(&last) = page.last() else {
            break;
        };
        for org_id in &page {
            if let Err(err) = reconcile_org(pool, *org_id).await {
                if is_retryable(&err) {
                    tracing::warn!(
                        %org_id,
                        error = %err,
                        "storage reconcile failed for an organization"
                    );
                    if first_retryable.is_none() {
                        first_retryable = Some(err);
                    }
                } else if is_deleted_org(&err) {
                    tracing::warn!(
                        %org_id,
                        error = %err,
                        "storage reconcile skipped an organization deleted during the pass"
                    );
                } else {
                    tracing::error!(
                        %org_id,
                        error = %err,
                        "storage reconcile failed for an organization permanently; the next daily pass retries it"
                    );
                }
            }
        }
        if page.len() < page_size {
            break;
        }
        after = last;
    }
    match first_retryable {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

/// Resolves when `shutdown` is `true` or its sender is gone.
async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}
