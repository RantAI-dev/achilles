//! The daily sweep for unfinished uploads under `blobs/` whose key no row holds. A server that
//! stops between the S3 start and its database write leaves one, and S3 bills for it unseen.
//!
//! One bucket belongs to one database: an upload under `blobs/` without a row counts as garbage.
//! Keys of recordings (`egress/`) and storage probes (`_smoke/`) are never touched.

use std::collections::HashSet;
use std::time::Duration;

use sqlx::PgPool;
use tokio::sync::watch;
use uuid::{Uuid, Version};

use crate::cleanup::cutoff_ms;
use crate::error::BlobError;
use crate::orphan_keys::{BlobCleanupConfig, BlobCleanupDeps, enqueue_orphan_key};
use crate::pass_lock::{run_every, run_locked};
use crate::service::final_key;
use crate::store::{StoreError, UnfinishedUpload, UploadMarker};

/// How often the unfinished uploads are swept.
pub const UNKNOWN_UPLOADS_SWEEP_INTERVAL: Duration = Duration::from_secs(86_400);

const LOCK_NAME: &str = "achilles_blob_unknown_uploads_sweep";
const PREFIX: &str = "blobs/";
/// Most keys queued in one transaction.
const QUEUE_BATCH: usize = 500;
/// A marker holds an upload id, which R2 writes anew in every answer, so a listing that circles
/// may never repeat one. This ends such a pass.
const MAX_PAGES: usize = 1_000;
/// The drain takes 100 keys every 5 minutes, and newer keys would wait behind a longer queue.
const MAX_QUEUED: usize = 1_000;

/// Counts of one sweep of the unfinished uploads.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UnknownUploadsSweepReport {
    pub skipped_locked: bool,
    pub scanned: usize,
    pub queued: usize,
    /// Younger than the minimum age.
    pub young: usize,
    /// Old, and an upload row or a blob holds its key, or its blob is still pending.
    pub known: usize,
    /// Keys not shaped `blobs/{org}/{blob}/{attempt}`, which the sweep never touches.
    pub strange: usize,
    /// Neither S3 nor the attempt id says when these started.
    pub undated: usize,
}

/// Runs one sweep of the unfinished uploads under the job's advisory lock.
pub async fn run_unknown_uploads_sweep_once(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<UnknownUploadsSweepReport, BlobError> {
    let report = run_locked(&deps.pool, LOCK_NAME, sweep(deps, config)).await?;
    Ok(report.unwrap_or(UnknownUploadsSweepReport {
        skipped_locked: true,
        ..Default::default()
    }))
}

/// Runs [`run_unknown_uploads_sweep_once`] every `interval` until shutdown.
pub async fn run_unknown_uploads_sweep_loop(
    deps: BlobCleanupDeps,
    interval: Duration,
    shutdown: watch::Receiver<bool>,
) {
    run_every("blob unknown uploads sweep", interval, shutdown, || async {
        run_unknown_uploads_sweep_once(&deps, BlobCleanupConfig::DEFAULT)
            .await
            .map(|_| ())
    })
    .await;
}

/// Queues the old uploads whose key no row holds, for the drain to abort.
async fn sweep(
    deps: &BlobCleanupDeps,
    config: BlobCleanupConfig,
) -> Result<UnknownUploadsSweepReport, BlobError> {
    // Fixed for the whole pass, so uploads that come of age meanwhile wait for the next one.
    let cutoff = cutoff_ms(&deps.pool, config.sweep_min_age).await?;
    let mut report = UnknownUploadsSweepReport::default();
    let mut after: Option<UploadMarker> = None;
    // A store that cycles its markers must fail the pass instead of paging forever under the lock.
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut pages = 0;
    loop {
        let page = match tokio::time::timeout(
            config.list_timeout,
            deps.store.list_multipart_uploads(PREFIX, after.as_ref()),
        )
        .await
        {
            Ok(Ok(page)) => page,
            Ok(Err(StoreError::Timeout)) | Err(_) => return Err(BlobError::Timeout),
            Ok(Err(err)) => return Err(BlobError::Upstream(err.to_string())),
        };
        if let Some(next) = &page.next
            && !seen.insert((next.key.clone(), next.upload_id.clone()))
        {
            return Err(BlobError::Upstream(
                "list_multipart_uploads repeated its marker".to_owned(),
            ));
        }
        // Such pages could go on for ever without one upload to count against a limit.
        if page.next.is_some() && page.uploads.is_empty() {
            return Err(BlobError::Upstream(
                "list_multipart_uploads gave an empty page that was not the last".to_owned(),
            ));
        }
        pages += 1;
        report.scanned += page.uploads.len();

        let mut old = Vec::new();
        for upload in page.uploads {
            let Some(attempt_id) = attempt_id(&upload.key) else {
                report.strange += 1;
                continue;
            };
            match started_ms(upload.initiated_ms, attempt_id) {
                Some(started) if started < cutoff => old.push(upload),
                Some(_) => report.young += 1,
                None => report.undated += 1,
            }
        }
        let listed = old.len();
        let mut unknown = without_a_row(&deps.pool, old).await?;
        report.known += listed - unknown.len();
        let room = MAX_QUEUED - report.queued;
        let cut_short = unknown.len() > room;
        unknown.truncate(room);
        for batch in unknown.chunks(QUEUE_BATCH) {
            queue(&deps.pool, batch).await?;
            report.queued += batch.len();
        }

        if report.queued == MAX_QUEUED && (cut_short || page.next.is_some()) {
            tracing::warn!(
                queued = report.queued,
                "blob unknown uploads sweep stopped at its queue limit"
            );
            break;
        }
        let Some(next) = page.next else { break };
        if pages == MAX_PAGES {
            tracing::warn!(
                pages,
                "blob unknown uploads sweep stopped at its page limit"
            );
            break;
        }
        after = Some(next);
    }
    tracing::info!(
        scanned = report.scanned,
        queued = report.queued,
        young = report.young,
        known = report.known,
        strange = report.strange,
        undated = report.undated,
        "blob unknown uploads sweep pass finished"
    );
    Ok(report)
}

/// The attempt id of a key exactly shaped `blobs/{org}/{blob}/{attempt}`.
fn attempt_id(key: &str) -> Option<Uuid> {
    let mut parts = key.strip_prefix(PREFIX)?.splitn(3, '/');
    let mut id = || Uuid::parse_str(parts.next()?).ok();
    let (org_id, blob_id, attempt_id) = (id()?, id()?, id()?);
    // Uuid parses other spellings too; only the one the server writes counts.
    (final_key(org_id, blob_id, attempt_id) == key).then_some(attempt_id)
}

/// When the upload started: what S3 says, else the time in the `UUIDv7` attempt id.
fn started_ms(initiated_ms: Option<i64>, attempt_id: Uuid) -> Option<i64> {
    initiated_ms.or_else(|| {
        // A v1 id holds a time too, but the server writes none.
        if attempt_id.get_version() != Some(Version::SortRand) {
            return None;
        }
        let (seconds, nanos) = attempt_id.get_timestamp()?.to_unix();
        i64::try_from(seconds)
            .ok()?
            .checked_mul(1_000)?
            .checked_add(i64::from(nanos / 1_000_000))
    })
}

/// The uploads of one page whose key no row holds. Never by upload id: R2 gives another one in
/// every listing. A key is used for one create call, so a second upload of a known key, which a
/// repeated call could leave, stays until the row is gone or the storage's own 7-day limit.
/// A start commits its blob before it asks S3, so the row of a pending blob's upload may come at
/// any moment, however old the clocks make the upload look.
async fn without_a_row(
    pool: &PgPool,
    mut uploads: Vec<UnfinishedUpload>,
) -> Result<Vec<UnfinishedUpload>, BlobError> {
    if uploads.is_empty() {
        return Ok(uploads);
    }
    let keys: Vec<&str> = uploads.iter().map(|u| u.key.as_str()).collect();
    let held: HashSet<String> = sqlx::query_scalar(
        "SELECT key FROM unnest($1::text[]) AS listed (key) \
         WHERE EXISTS (SELECT 1 FROM blob_multipart_uploads WHERE storage_key = key) \
            OR EXISTS (SELECT 1 FROM blobs WHERE storage_key = key) \
            OR EXISTS (SELECT 1 FROM blobs WHERE org_id = split_part(key, '/', 2)::uuid \
                       AND id = split_part(key, '/', 3)::uuid AND status = 'pending')",
    )
    .bind(keys)
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    uploads.retain(|u| !held.contains(&u.key));
    Ok(uploads)
}

async fn queue(pool: &PgPool, batch: &[UnfinishedUpload]) -> Result<(), BlobError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    for upload in batch {
        enqueue_orphan_key(
            &mut tx,
            &upload.key,
            Some(&upload.upload_id),
            Duration::ZERO,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}
