//! Clean-up of single uploads that never finished: their pending `blobs` rows past the deadline,
//! and the staged objects under `uploads/` that no pending row owns. A multipart upload ends
//! through its own states, in `service/multipart_expiry.rs`, which the same loop runs.

use std::collections::HashSet;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext, AuditEvent, Outcome};
use achilles_perm::{OrgId, PgTupleWriter};
use serde_json::json;
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::BlobError;
use crate::orphan_keys::{BlobCleanupConfig, BlobCleanupDeps, enqueue_orphan_key, millis};
use crate::pass_lock::{run_every, run_locked};
use crate::reclaim::{blob_tuples, delete_row_unless_referenced};
use crate::service::{run_multipart_expiry_once, staging_key};
use crate::store::StoreError;

/// How often pending uploads past their deadline are removed.
pub const PENDING_CLEANUP_INTERVAL: Duration = Duration::from_secs(300);
/// How often `uploads/` is swept.
pub const UPLOADS_SWEEP_INTERVAL: Duration = Duration::from_secs(86_400);

const PENDING_CLEANUP_LOCK_NAME: &str = "achilles_blob_pending_cleanup";
const UPLOADS_SWEEP_LOCK_NAME: &str = "achilles_blob_uploads_sweep";
const UPLOADS_PREFIX: &str = "uploads/";

/// Counts of one pending clean-up pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PendingCleanupReport {
    pub skipped_locked: bool,
    pub deleted: usize,
    /// Blobs that were ready, gone or no longer expired once their row was locked.
    pub left: usize,
    pub kept_referenced: usize,
    pub failed: usize,
}

/// Counts of one `uploads/` sweep.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UploadsSweepReport {
    pub skipped_locked: bool,
    pub scanned: usize,
    pub queued: usize,
    /// Keys not shaped `uploads/{org}/{blob}`, which the sweep never touches.
    pub strange: usize,
}

/// Runs one pending clean-up pass under the job's advisory lock.
pub async fn run_pending_cleanup_once(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<PendingCleanupReport, BlobError> {
    let report = run_locked(
        &deps.pool,
        PENDING_CLEANUP_LOCK_NAME,
        remove_expired_pending(deps, config),
    )
    .await?;
    Ok(report.unwrap_or(PendingCleanupReport {
        skipped_locked: true,
        ..Default::default()
    }))
}

/// Runs one `uploads/` sweep under the job's advisory lock.
pub async fn run_uploads_sweep_once(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<UploadsSweepReport, BlobError> {
    let report = run_locked(
        &deps.pool,
        UPLOADS_SWEEP_LOCK_NAME,
        sweep_uploads(deps, config),
    )
    .await?;
    Ok(report.unwrap_or(UploadsSweepReport {
        skipped_locked: true,
        ..Default::default()
    }))
}

/// Runs [`run_pending_cleanup_once`] and [`run_multipart_expiry_once`] every `interval` until
/// shutdown.
pub async fn run_pending_cleanup_loop(
    deps: BlobCleanupDeps,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    run_every("blob pending cleanup", interval, shutdown, || async {
        let single = run_pending_cleanup_once(&deps, BlobCleanupConfig::DEFAULT).await;
        let multipart = run_multipart_expiry_once(&deps, BlobCleanupConfig::DEFAULT).await;
        single.and(multipart).map(|_| ())
    })
    .await;
}

/// Runs [`run_uploads_sweep_once`] every `interval` until shutdown.
pub async fn run_uploads_sweep_loop(
    deps: BlobCleanupDeps,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    run_every("blob uploads sweep", interval, shutdown, || async {
        run_uploads_sweep_once(&deps, BlobCleanupConfig::DEFAULT)
            .await
            .map(|_| ())
    })
    .await;
}

async fn remove_expired_pending(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<PendingCleanupReport, BlobError> {
    if config.pending_batch_limit <= 0 {
        return Err(BlobError::Internal(
            "pending_batch_limit must be positive".to_owned(),
        ));
    }
    let grace_ms = millis(config.pending_grace)?;
    // Fixed for the whole pass, so blobs that expire meanwhile wait for the next one and it ends.
    let cutoff: String = sqlx::query_scalar("SELECT (now() - $1 * interval '1 millisecond')::text")
        .bind(grace_ms)
        .fetch_one(&deps.pool)
        .await?;
    let mut report = PendingCleanupReport::default();
    // A keyset position, so rows that stay (kept or failed) never hold back the ones after them.
    let mut after: (String, Uuid) = ("-infinity".to_owned(), Uuid::nil());
    loop {
        let batch: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
            "SELECT id, org_id, expires_at::text FROM blobs \
             WHERE status = 'pending' AND upload_kind = 'single' \
               AND expires_at < $1::timestamptz \
               AND (expires_at, id) > ($2::timestamptz, $3) \
             ORDER BY expires_at, id \
             LIMIT $4",
        )
        .bind(&cutoff)
        .bind(&after.0)
        .bind(after.1)
        .bind(config.pending_batch_limit)
        .fetch_all(&deps.pool)
        .await?;
        let full = i64::try_from(batch.len()).ok() == Some(config.pending_batch_limit);
        for (blob_id, org_id, expires_at) in batch {
            after = (expires_at, blob_id);
            match remove_one(deps, grace_ms, org_id, blob_id).await {
                Ok(Removal::Deleted) => report.deleted += 1,
                Ok(Removal::Left) => report.left += 1,
                Ok(Removal::Referenced) => {
                    report.kept_referenced += 1;
                    tracing::warn!(%org_id, %blob_id, "an expired pending blob is still referenced; keeping it");
                }
                Err(err) => {
                    report.failed += 1;
                    tracing::warn!(%org_id, %blob_id, error = %err, "removing an expired pending blob failed");
                }
            }
        }
        if !full {
            break;
        }
    }
    if report != PendingCleanupReport::default() {
        tracing::info!(
            deleted = report.deleted,
            left = report.left,
            kept_referenced = report.kept_referenced,
            failed = report.failed,
            "blob pending cleanup pass finished"
        );
    }
    Ok(report)
}

enum Removal {
    Deleted,
    Left,
    Referenced,
}

/// Deletes one expired pending blob in its own transaction. A blob that stays is rolled back,
/// release included, before returning, so the next row of its org does not wait for that.
async fn remove_one(
    deps: &BlobCleanupDeps,
    grace_ms: i64,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<Removal, BlobError> {
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    // The canonical order: org storage, reservation, blob row.
    deps.quota_guard.lock_org_storage(&mut tx, org_id).await?;
    deps.quota_guard.release(&mut tx, org_id, blob_id).await?;
    let still_expired: Option<bool> = sqlx::query_scalar(
        "SELECT status = 'pending' AND upload_kind = 'single' \
           AND expires_at < now() - $3 * interval '1 millisecond' \
         FROM blobs WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(org_id)
    .bind(blob_id)
    .bind(grace_ms)
    .fetch_optional(&mut *tx)
    .await?;
    if still_expired != Some(true) {
        tx.rollback().await?;
        return Ok(Removal::Left);
    }
    let tuples = blob_tuples(&mut tx, org_id, blob_id).await?;
    deps.quota_guard
        .drop_registrations(&mut tx, org_id, blob_id)
        .await?;
    if !delete_row_unless_referenced(&mut tx, org_id, blob_id).await? {
        tx.rollback().await?;
        return Ok(Removal::Referenced);
    }
    if !tuples.is_empty() {
        let ctx = AuditContext {
            actor: Actor::system(),
            request_id: None,
        };
        PgTupleWriter::delete(&mut tx, OrgId::new(org_id)?, &ctx, &tuples).await?;
    }
    // The presigned PUT ended with the deadline, so the staged object can go at once.
    enqueue_orphan_key(&mut tx, &staging_key(org_id, blob_id), None, Duration::ZERO).await?;
    achilles_audit::record(
        &mut tx,
        &AuditEvent {
            org_id: Some(org_id),
            actor: Actor::system(),
            request_id: None,
            action: "blob.deleted".to_owned(),
            object_type: Some("blob".to_owned()),
            object_id: Some(blob_id),
            outcome: Outcome::Succeeded,
            metadata: json!({ "reason": "upload_expired" }),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Removal::Deleted)
}

/// Queues the old `uploads/` objects no pending row owns. Queueing instead of deleting here leaves
/// timeouts and retries to the drain. No lock is needed between the check and the delete: a new
/// blob gets a new id, so no row can come to own an old key.
async fn sweep_uploads(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<UploadsSweepReport, BlobError> {
    let mut report = UploadsSweepReport::default();
    let mut continuation_token: Option<String> = None;
    // A store that cycles its token must fail the pass instead of paging forever under the lock.
    let mut seen_tokens: HashSet<String> = HashSet::new();
    loop {
        let page = match tokio::time::timeout(
            config.list_timeout,
            deps.store
                .list_prefix(UPLOADS_PREFIX, continuation_token.as_deref()),
        )
        .await
        {
            Ok(Ok(page)) => page,
            Ok(Err(StoreError::Timeout)) | Err(_) => return Err(BlobError::Timeout),
            Ok(Err(err)) => return Err(BlobError::Upstream(err.to_string())),
        };
        if let Some(next) = page.next_continuation_token.as_deref()
            && (next.is_empty() || !seen_tokens.insert(next.to_owned()))
        {
            return Err(BlobError::Upstream(
                "list_prefix repeated continuation token".to_owned(),
            ));
        }
        report.scanned += page.objects.len();

        let cutoff_ms = cutoff_ms(&deps.pool, config.sweep_min_age).await?;
        let mut old: Vec<(String, Uuid, Uuid)> = Vec::new();
        for object in page.objects {
            match staged_ids(&object.key) {
                Some((org_id, blob_id)) if object.last_modified_ms < cutoff_ms => {
                    old.push((object.key, org_id, blob_id));
                }
                Some(_) => {}
                None => report.strange += 1,
            }
        }
        report.queued += queue_unowned(deps, old).await?;

        match page.next_continuation_token {
            Some(next) => continuation_token = Some(next),
            None => break,
        }
    }
    if report.queued > 0 || report.strange > 0 {
        tracing::info!(
            scanned = report.scanned,
            queued = report.queued,
            strange = report.strange,
            "blob uploads sweep pass finished"
        );
    }
    Ok(report)
}

/// The time `min_age` before now by the database's clock, in Unix milliseconds.
pub(crate) async fn cutoff_ms(pool: &PgPool, min_age: Duration) -> Result<i64, BlobError> {
    Ok(sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM (now() - $1 * interval '1 millisecond')) * 1000)::bigint",
    )
    .bind(millis(min_age)?)
    .fetch_one(pool)
    .await?)
}

async fn queue_unowned(
    deps: &BlobCleanupDeps,
    old: Vec<(String, Uuid, Uuid)>,
) -> Result<usize, BlobError> {
    if old.is_empty() {
        return Ok(0);
    }
    let ids: Vec<Uuid> = old.iter().map(|(_, _, blob_id)| *blob_id).collect();
    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    let pending: HashSet<(Uuid, Uuid)> = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT org_id, id FROM blobs WHERE id = ANY($1) AND status = 'pending'",
    )
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    let mut queued = 0;
    for (key, org_id, blob_id) in old {
        if pending.contains(&(org_id, blob_id)) {
            continue;
        }
        enqueue_orphan_key(&mut tx, &key, None, Duration::ZERO).await?;
        queued += 1;
    }
    tx.commit().await?;
    Ok(queued)
}

/// The ids of a key exactly shaped `uploads/{org}/{blob}`.
pub(crate) fn staged_ids(key: &str) -> Option<(Uuid, Uuid)> {
    let (org, blob) = key.strip_prefix(UPLOADS_PREFIX)?.split_once('/')?;
    let org_id = Uuid::parse_str(org).ok()?;
    let blob_id = Uuid::parse_str(blob).ok()?;
    // Uuid parses other spellings too; only the one the server writes counts.
    (staging_key(org_id, blob_id) == key).then_some((org_id, blob_id))
}
