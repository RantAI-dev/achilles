//! `blob_orphan_keys`: storage keys no row owns, deleted from S3 with retry.
//!
//! Callers add keys with [`enqueue_orphan_key`] in the transaction that stops owning them. The
//! drain claims one key at a time by moving its `next_attempt_at` forward, holds no database
//! connection from the pool during an S3 call, and removes the row only if nothing wrote it since
//! the claim.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use sqlx::{PgConnection, PgPool};
use tokio::sync::watch;

use crate::cleanup::staged_ids;
use crate::error::BlobError;
use crate::guards::BlobQuotaGuard;
use crate::pass_lock::{run_every, run_locked};
use crate::store::{ObjectStore, StoreError};

/// How often the queue is drained.
pub const ORPHAN_DRAIN_INTERVAL: Duration = Duration::from_secs(300);

const ORPHAN_DRAIN_LOCK_NAME: &str = "achilles_blob_orphan_drain";
/// The only prefixes the queue may delete under. `egress/` and `exports/` have their own jobs.
const ORPHAN_PREFIXES: [&str; 2] = ["blobs/", "uploads/"];
/// The longest wait between two tries. A key is never given up.
const MAX_RETRY_DELAY: Duration = Duration::from_secs(24 * 60 * 60);

/// Dependencies of the blob clean-up jobs.
#[derive(Clone)]
pub struct BlobCleanupDeps {
    pub pool: PgPool,
    pub store: Arc<dyn ObjectStore>,
    /// Releases the reservation of an upload that never finished.
    pub quota_guard: Arc<dyn BlobQuotaGuard>,
}

impl fmt::Debug for BlobCleanupDeps {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BlobCleanupDeps").finish_non_exhaustive()
    }
}

/// Tunable bounds of the blob clean-up jobs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BlobCleanupConfig {
    /// Most keys one drain pass takes.
    pub drain_limit: usize,
    /// How long a claimed key stays out of other drains. Longer than the S3 calls for one key.
    pub claim_lease: Duration,
    pub s3_timeout: Duration,
    /// How long after its deadline a pending upload is left alone, because a completion that
    /// started in time may still be copying.
    pub pending_grace: Duration,
    pub pending_batch_limit: i64,
    /// Minimum age before a sweep treats an `uploads/` object or an unfinished upload as left behind.
    pub sweep_min_age: Duration,
    pub list_timeout: Duration,
}

impl BlobCleanupConfig {
    pub const DEFAULT: Self = Self {
        drain_limit: 100,
        claim_lease: Duration::from_secs(300),
        s3_timeout: Duration::from_secs(5),
        pending_grace: Duration::from_secs(3_600),
        pending_batch_limit: 500,
        sweep_min_age: Duration::from_secs(86_400),
        list_timeout: Duration::from_secs(30),
    };
}

impl Default for BlobCleanupConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Counts of one drain pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OrphanDrainReport {
    pub skipped_locked: bool,
    pub claimed: usize,
    pub deleted: usize,
    /// Keys dropped from the queue because a row names them.
    pub dropped_named: usize,
    pub failed: usize,
    /// Keys kept because another writer changed the row during the S3 calls.
    pub changed: usize,
}

/// Queues `storage_key` for deletion no earlier than `delay` from now, in the caller's
/// transaction. A key already queued keeps a known `upload_id` and the later of the two times.
/// A key outside `blobs/` and `uploads/` is refused.
pub async fn enqueue_orphan_key(
    conn: &mut PgConnection,
    storage_key: &str,
    upload_id: Option<&str>,
    delay: Duration,
) -> Result<(), BlobError> {
    if !has_orphan_prefix(storage_key) {
        return Err(BlobError::Internal(format!(
            "an orphan key must start with blobs/ or uploads/: {storage_key}"
        )));
    }
    sqlx::query(
        "INSERT INTO blob_orphan_keys (storage_key, upload_id, next_attempt_at) \
         VALUES ($1, $2, now() + $3 * interval '1 millisecond') \
         ON CONFLICT (storage_key) DO UPDATE SET \
           upload_id = COALESCE(EXCLUDED.upload_id, blob_orphan_keys.upload_id), \
           next_attempt_at = GREATEST(blob_orphan_keys.next_attempt_at, EXCLUDED.next_attempt_at), \
           updated_at = now()",
    )
    .bind(storage_key)
    .bind(upload_id)
    .bind(millis(delay)?)
    .execute(conn)
    .await?;
    Ok(())
}

/// Runs one drain pass under the job's advisory lock.
pub async fn run_orphan_drain_once(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<OrphanDrainReport, BlobError> {
    let report = run_locked(
        &deps.pool,
        ORPHAN_DRAIN_LOCK_NAME,
        drain_orphan_keys(deps, config),
    )
    .await?;
    Ok(report.unwrap_or(OrphanDrainReport {
        skipped_locked: true,
        ..Default::default()
    }))
}

/// Runs [`run_orphan_drain_once`] every `interval` until shutdown.
pub async fn run_orphan_drain_loop(
    deps: BlobCleanupDeps,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    run_every("blob orphan drain", interval, shutdown, || async {
        run_orphan_drain_once(&deps, BlobCleanupConfig::DEFAULT)
            .await
            .map(|_| ())
    })
    .await;
}

/// The drain without the advisory lock. The claim alone keeps two of these off one key; the lock
/// only spares a second server the work.
pub async fn drain_orphan_keys(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<OrphanDrainReport, BlobError> {
    let lease_ms = millis(config.claim_lease)?;
    // Only keys due when the pass began, so one that fails and comes due again waits for the next.
    let pass_start: String = sqlx::query_scalar("SELECT now()::text")
        .fetch_one(&deps.pool)
        .await?;
    let mut report = OrphanDrainReport::default();
    while report.claimed < config.drain_limit {
        let Some(claim) = claim_next(&deps.pool, &pass_start, lease_ms).await? else {
            break;
        };
        report.claimed += 1;
        // One key that cannot be written back is retried after its lease; the rest go on.
        if let Err(err) = drain_key(deps, config, &claim, &mut report).await {
            tracing::warn!(key = %claim.storage_key, error = %err, "draining an orphan key failed");
        }
    }
    log_drain(&deps.pool, &report).await?;
    Ok(report)
}

struct Claim {
    storage_key: String,
    upload_id: Option<String>,
    attempts: i32,
    /// The row version the claim wrote. Any later writer changes it.
    version: String,
}

async fn claim_next(
    pool: &PgPool,
    pass_start: &str,
    lease_ms: i64,
) -> Result<Option<Claim>, BlobError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let row: Option<(String, Option<String>, i32, String)> = sqlx::query_as(
        "UPDATE blob_orphan_keys \
         SET next_attempt_at = now() + $2 * interval '1 millisecond', updated_at = now() \
         WHERE storage_key = ( \
             SELECT storage_key FROM blob_orphan_keys \
             WHERE next_attempt_at <= $1::timestamptz \
             ORDER BY next_attempt_at, storage_key \
             LIMIT 1 \
             FOR UPDATE SKIP LOCKED) \
         RETURNING storage_key, upload_id, attempts, xmin::text",
    )
    .bind(pass_start)
    .bind(lease_ms)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(
        row.map(|(storage_key, upload_id, attempts, version)| Claim {
            storage_key,
            upload_id,
            attempts,
            version,
        }),
    )
}

async fn drain_key(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
    claim: &Claim,
    report: &mut OrphanDrainReport,
) -> Result<(), BlobError> {
    let key = claim.storage_key.as_str();
    if key_is_named(&deps.pool, key).await? {
        tracing::warn!(
            key,
            "a queued orphan key is named by a row; keeping the object"
        );
        report.dropped_named += 1;
        remove_if_unchanged(&deps.pool, claim, report).await?;
        return Ok(());
    }
    match delete_from_store(deps.store.as_ref(), config.s3_timeout, claim).await {
        Ok(()) => {
            report.deleted += 1;
            // The queue row goes too, so this line is what is left to trace a deleted object by.
            tracing::info!(key, "deleted an orphan key");
            remove_if_unchanged(&deps.pool, claim, report).await
        }
        Err(cause) => {
            report.failed += 1;
            tracing::warn!(key, cause = %cause, "deleting an orphan key failed; it will be retried");
            postpone(&deps.pool, claim).await
        }
    }
}

/// Whether any live row names `key`. A pending row has no `storage_key` yet, so its staged object
/// is named by the ids in the key. One statement on purpose: a table added here joins it with
/// `OR EXISTS`, because two separate reads would miss a key that moves between the tables. An
/// upload that turns `ready` moves its key to `blobs`.
async fn key_is_named(pool: &PgPool, key: &str) -> Result<bool, BlobError> {
    let (org_id, blob_id) = staged_ids(key).unzip();
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM blobs WHERE storage_key = $1) \
             OR EXISTS (SELECT 1 FROM blobs WHERE org_id = $2 AND id = $3 AND status = 'pending') \
             OR EXISTS (SELECT 1 FROM blob_multipart_uploads \
                        WHERE storage_key = $1 AND state IN ('open', 'completing', 'verifying'))",
    )
    .bind(key)
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(pool)
    .await?)
}

async fn delete_from_store(
    store: &dyn ObjectStore,
    timeout: Duration,
    claim: &Claim,
) -> Result<(), String> {
    let key = claim.storage_key.as_str();
    // The queue may be written by SQL that skips enqueue_orphan_key's check.
    if !has_orphan_prefix(key) {
        return Err("the key is outside blobs/ and uploads/".to_owned());
    }
    if let Some(upload_id) = claim.upload_id.as_deref() {
        match tokio::time::timeout(timeout, store.abort_multipart(key, upload_id)).await {
            // An upload the store no longer has needs no abort.
            Ok(Ok(()) | Err(StoreError::NoSuchUpload)) => {}
            Ok(Err(err)) => return Err(err.to_string()),
            Err(_elapsed) => return Err("aborting the upload timed out".to_owned()),
        }
    }
    match tokio::time::timeout(timeout, store.delete(key)).await {
        Ok(Ok(()) | Err(StoreError::Missing)) => Ok(()),
        Ok(Err(err)) => Err(err.to_string()),
        Err(_elapsed) => Err("deleting the object timed out".to_owned()),
    }
}

async fn remove_if_unchanged(
    pool: &PgPool,
    claim: &Claim,
    report: &mut OrphanDrainReport,
) -> Result<(), BlobError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let removed =
        sqlx::query("DELETE FROM blob_orphan_keys WHERE storage_key = $1 AND xmin::text = $2")
            .bind(&claim.storage_key)
            .bind(&claim.version)
            .execute(&mut *tx)
            .await?;
    tx.commit().await?;
    if removed.rows_affected() == 0 {
        report.changed += 1;
    }
    Ok(())
}

/// Counts the failed try and sets the next one. A newer writer's later time is kept.
async fn postpone(pool: &PgPool, claim: &Claim) -> Result<(), BlobError> {
    let delay = retry_delay(claim.attempts);
    let mut tx = achilles_db::begin_request(pool).await?;
    sqlx::query(
        "UPDATE blob_orphan_keys SET \
           attempts = LEAST(attempts, 2147483646) + 1, \
           next_attempt_at = GREATEST( \
             now() + $3 * interval '1 millisecond', \
             CASE WHEN xmin::text = $2 THEN '-infinity'::timestamptz ELSE next_attempt_at END), \
           updated_at = now() \
         WHERE storage_key = $1",
    )
    .bind(&claim.storage_key)
    .bind(&claim.version)
    .bind(millis(delay)?)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// The wait after a failed try, given the tries before it: 1, 5, 25 minutes and so on, at most
/// 24 hours.
fn retry_delay(earlier_attempts: i32) -> Duration {
    let minutes = 5_u64.saturating_pow(u32::try_from(earlier_attempts).unwrap_or(0));
    Duration::from_secs(minutes.saturating_mul(60)).min(MAX_RETRY_DELAY)
}

async fn log_drain(pool: &PgPool, report: &OrphanDrainReport) -> Result<(), BlobError> {
    let (waiting, older_than_a_day): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE created_at < now() - interval '1 day') \
         FROM blob_orphan_keys",
    )
    .fetch_one(pool)
    .await?;
    if report.claimed > 0 || waiting > 0 {
        tracing::info!(
            claimed = report.claimed,
            deleted = report.deleted,
            dropped_named = report.dropped_named,
            failed = report.failed,
            changed = report.changed,
            waiting,
            older_than_a_day,
            "blob orphan drain pass finished"
        );
    }
    Ok(())
}

/// Whether the drain may delete `key`. Such a key gets a row only through `BlobService`'s own
/// create and complete, never by registering an object that is already in the store.
pub(crate) fn has_orphan_prefix(key: &str) -> bool {
    ORPHAN_PREFIXES.iter().any(|prefix| key.starts_with(prefix))
}

pub(crate) fn millis(duration: Duration) -> Result<i64, BlobError> {
    i64::try_from(duration.as_millis())
        .map_err(|_| BlobError::Internal("blob clean-up duration overflow".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_delay_grows_by_five_and_stops_at_a_day() {
        let minutes = |attempts| retry_delay(attempts).as_secs() / 60;
        assert_eq!([0, 1, 2, 3, 4].map(minutes), [1, 5, 25, 125, 625]);
        assert_eq!(minutes(5), 1_440);
        assert_eq!(minutes(i32::MAX), 1_440);
    }
}
