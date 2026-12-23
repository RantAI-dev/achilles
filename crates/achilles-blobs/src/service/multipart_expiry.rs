//! What the 5-minute clean-up does for uploads in parts: aborts the expired ones, removes the
//! blobs a crash inside start left without an upload row, and removes ended uploads after a day.
//! Each upload gets a short transaction of its own, so one that fails does not stop the rest.

use sqlx::{AssertSqlSafe, PgPool};

use super::multipart_end::{
    Ended, Ender, Removed, Rowless, abort_in_store, end_open_upload, remove_ended_upload,
    remove_rowless_upload,
};
use super::*;
use crate::orphan_keys::{BlobCleanupConfig, BlobCleanupDeps};
use crate::pass_lock::run_locked;

const MULTIPART_EXPIRY_LOCK_NAME: &str = "achilles_blob_multipart_expiry";

/// Counts of one multipart expiry pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MultipartExpiryReport {
    pub skipped_locked: bool,
    /// Open uploads aborted because they expired.
    pub expired: usize,
    /// Blobs removed that never got an upload row.
    pub unstarted_removed: usize,
    /// Failed and aborted uploads removed.
    pub ended_removed: usize,
    /// Uploads that were locked or had changed when their turn came.
    pub left: usize,
    pub kept_referenced: usize,
    pub failed: usize,
}

/// Runs one multipart expiry pass under the job's advisory lock.
pub async fn run_multipart_expiry_once(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<MultipartExpiryReport, BlobError> {
    let report = run_locked(
        &deps.pool,
        MULTIPART_EXPIRY_LOCK_NAME,
        expire_uploads(deps, config),
    )
    .await?;
    Ok(report.unwrap_or(MultipartExpiryReport {
        skipped_locked: true,
        ..Default::default()
    }))
}

#[derive(Clone, Copy)]
enum Step {
    /// Open and past `expires_at`.
    Expired,
    /// Pending for an hour with no upload row.
    Unstarted,
    /// Failed or aborted a day ago.
    Ended,
}

impl Step {
    /// Candidates due at `$1`, after the keyset position `($2, $3)`, at most `$4`.
    const fn candidates(self) -> &'static str {
        match self {
            Self::Expired => {
                "SELECT org_id, blob_id, expires_at::text FROM blob_multipart_uploads \
                 WHERE state = 'open' AND expires_at <= $1::timestamptz \
                   AND (expires_at, blob_id) > ($2::timestamptz, $3) \
                 ORDER BY expires_at, blob_id LIMIT $4"
            }
            // Ordered by the deadline, which the index of pending blobs holds.
            Self::Unstarted => {
                "SELECT b.org_id, b.id, b.expires_at::text FROM blobs b \
                 WHERE b.status = 'pending' AND b.upload_kind = 'multipart' \
                   AND b.created_at <= $1::timestamptz \
                   AND (b.expires_at, b.id) > ($2::timestamptz, $3) \
                   AND NOT EXISTS (SELECT 1 FROM blob_multipart_uploads u \
                                   WHERE u.org_id = b.org_id AND u.blob_id = b.id) \
                 ORDER BY b.expires_at, b.id LIMIT $4"
            }
            Self::Ended => {
                "SELECT org_id, blob_id, updated_at::text FROM blob_multipart_uploads \
                 WHERE state IN ('failed', 'aborted') AND updated_at <= $1::timestamptz \
                   AND (updated_at, blob_id) > ($2::timestamptz, $3) \
                 ORDER BY updated_at, blob_id LIMIT $4"
            }
        }
    }

    const fn name(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::Unstarted => "unstarted",
            Self::Ended => "ended",
        }
    }
}

async fn expire_uploads(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<MultipartExpiryReport, BlobError> {
    if config.pending_batch_limit <= 0 {
        return Err(BlobError::Internal(
            "pending_batch_limit must be positive".to_owned(),
        ));
    }
    // Fixed for the whole pass, so what comes due meanwhile waits for the next one and it ends.
    let (now, an_hour_ago, a_day_ago): (String, String, String) = sqlx::query_as(
        "SELECT now()::text, (now() - interval '1 hour')::text, (now() - interval '1 day')::text",
    )
    .fetch_one(&deps.pool)
    .await?;
    let mut report = MultipartExpiryReport::default();
    let batch = config.pending_batch_limit;
    let steps = [
        (Step::Expired, now),
        (Step::Unstarted, an_hour_ago),
        (Step::Ended, a_day_ago),
    ];
    let mut listing: Result<(), BlobError> = Ok(());
    for (step, cutoff) in steps {
        let walked = walk(deps, config, step, &cutoff, batch, &mut report).await;
        listing = listing.and(walked);
    }
    if report != MultipartExpiryReport::default() {
        tracing::info!(
            expired = report.expired,
            unstarted_removed = report.unstarted_removed,
            ended_removed = report.ended_removed,
            left = report.left,
            kept_referenced = report.kept_referenced,
            failed = report.failed,
            "blob multipart expiry pass finished"
        );
    }
    listing.map(|()| report)
}

async fn walk(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
    step: Step,
    cutoff: &str,
    batch: i64,
    report: &mut MultipartExpiryReport,
) -> Result<(), BlobError> {
    // A keyset position, so rows that stay never hold back the ones after them.
    let mut after: (String, Uuid) = ("-infinity".to_owned(), Uuid::nil());
    loop {
        let rows = due(&deps.pool, step, cutoff, &after, batch).await?;
        let full = i64::try_from(rows.len()).ok() == Some(batch);
        for (org_id, blob_id, at) in rows {
            after = (at, blob_id);
            if let Err(err) = expire_one(deps, config, step, cutoff, org_id, blob_id, report).await
            {
                report.failed += 1;
                tracing::warn!(
                    %org_id,
                    %blob_id,
                    step = step.name(),
                    error = %err,
                    "cleaning up a multipart upload failed"
                );
            }
        }
        if !full {
            return Ok(());
        }
    }
}

async fn due(
    pool: &PgPool,
    step: Step,
    cutoff: &str,
    after: &(String, Uuid),
    batch: i64,
) -> Result<Vec<(Uuid, Uuid, String)>, BlobError> {
    Ok(sqlx::query_as(AssertSqlSafe(step.candidates()))
        .bind(cutoff)
        .bind(&after.0)
        .bind(after.1)
        .bind(batch)
        .fetch_all(pool)
        .await?)
}

async fn expire_one(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
    step: Step,
    cutoff: &str,
    org_id: Uuid,
    blob_id: Uuid,
    report: &mut MultipartExpiryReport,
) -> Result<(), BlobError> {
    let guard = deps.quota_guard.as_ref();
    let removed = match step {
        Step::Expired => {
            let by = Ender {
                actor: Actor::system(),
                request_id: None,
                expired_before: Some(cutoff),
            };
            match end_open_upload(&deps.pool, guard, org_id, blob_id, by).await? {
                Ended::Now {
                    storage_key,
                    upload_id,
                } => {
                    abort_in_store(
                        deps.store.as_ref(),
                        config.s3_timeout,
                        &storage_key,
                        &upload_id,
                    )
                    .await;
                    report.expired += 1;
                }
                Ended::Already(_) | Ended::Untouched => report.left += 1,
            }
            return Ok(());
        }
        Step::Unstarted => {
            let how = Rowless {
                actor: Actor::system(),
                request_id: None,
                reason: "upload_start_unfinished",
                queue: None,
                created_before: Some(cutoff),
            };
            remove_rowless_upload(&deps.pool, guard, org_id, blob_id, how).await?
        }
        Step::Ended => remove_ended_upload(&deps.pool, guard, org_id, blob_id, cutoff).await?,
    };
    match (removed, step) {
        (Removed::Done, Step::Unstarted) => report.unstarted_removed += 1,
        (Removed::Done, _) => report.ended_removed += 1,
        (Removed::Left, _) => report.left += 1,
        (Removed::Referenced, _) => {
            report.kept_referenced += 1;
            tracing::warn!(%org_id, %blob_id, "an ended upload is still referenced; keeping it");
        }
    }
    Ok(())
}
