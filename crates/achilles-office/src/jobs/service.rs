//! The import job service: enqueue, run, read and cancel, org-scoped throughout.
//!
//! Terminal transitions are the delicate part. `succeeded`, `failed` and `cancelled` each
//! happen in one transaction that locks the job row `FOR UPDATE`, verifies the job is not
//! already terminal, writes the new state, releases the source blob's reservation through
//! [`BlobQuotaGuard::release`], and schedules `blob.reclaim` through
//! `achilles_blobs::schedule_blob_reclaim`. Because the transition out of a non-terminal
//! state happens under that lock exactly once, a cancel racing a finish can never
//! double-release the reservation or double-schedule the reclaim: the loser sees a terminal
//! row and changes nothing.
//!
//! [`run_job`] acquiring the semaphore first means a queue-wait timeout
//! (`503 unavailable`, `Retry-After: 10`) leaves the job `queued` and untouched — no state
//! was written and the source reservation stays held — so the caller may run it again later.

use std::sync::Arc;

use achilles_blobs::{BlobQuotaGuard, schedule_blob_reclaim};
use achilles_db::BoxFuture;
use achilles_db::begin_request;
use sqlx::postgres::PgRow;
use sqlx::{AssertSqlSafe, PgConnection, PgPool, Row};
use uuid::Uuid;

use super::model::{OfficeImportJob, OfficeImportJobStatus, OfficeImportJobView};
use crate::error::OfficeError;
use crate::format::OfficeFormat;
use crate::semaphore::OfficeSemaphore;

/// The work one import job runs. Implementations read the source blob, guard it with the
/// streaming ZIP/XML checks, and return the asset they created (or `None`).
pub trait OfficeImportHandler: Send + Sync {
    fn handle<'a>(
        &'a self,
        job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<Option<Uuid>, OfficeError>>;
}

/// Enqueues, runs, reads and cancels import jobs against PostgreSQL.
pub struct OfficeImportService {
    pool: PgPool,
    semaphore: Arc<OfficeSemaphore>,
    quota_guard: Arc<dyn BlobQuotaGuard>,
}

const JOB_COLUMNS: &str = "id, org_id, created_by, source_blob_id, format, target_space_id, \
    status, result_asset_id, error_code, error_message, error_status, request_id, \
    trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_ms, \
    trunc(extract(epoch FROM updated_at) * 1000)::bigint AS updated_ms, \
    trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_ms, \
    trunc(extract(epoch FROM finished_at) * 1000)::bigint AS finished_ms";

impl OfficeImportService {
    #[must_use]
    pub fn new(
        pool: PgPool,
        semaphore: Arc<OfficeSemaphore>,
        quota_guard: Arc<dyn BlobQuotaGuard>,
    ) -> Self {
        Self {
            pool,
            semaphore,
            quota_guard,
        }
    }

    /// Creates a `queued` job and returns its view, suitable for HTTP `202 Accepted`.
    ///
    /// The source blob is not checked here: it carries no foreign key by design, and the
    /// handler that runs the job validates it (`ready`, owned, size) before parsing.
    pub async fn enqueue_job(
        &self,
        org_id: Uuid,
        created_by: Uuid,
        source_blob_id: Uuid,
        format: OfficeFormat,
        target_space_id: Option<Uuid>,
        request_id: &str,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO office_import_jobs \
             (id, org_id, created_by, source_blob_id, format, target_space_id, status, request_id) \
             VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7)",
        )
        .bind(id)
        .bind(org_id)
        .bind(created_by)
        .bind(source_blob_id)
        .bind(format.as_str())
        .bind(target_space_id)
        .bind(request_id)
        .execute(&self.pool)
        .await?;
        let job = self
            .fetch_job(org_id, id)
            .await?
            .ok_or(OfficeError::Internal("enqueued job vanished".to_owned()))?;
        Ok(job.view())
    }

    /// Reads one job, strictly inside its organization. `None` maps to `404 not_found`, the
    /// same answer for an unknown id and another organization's id.
    pub async fn get_job(
        &self,
        org_id: Uuid,
        job_id: Uuid,
    ) -> Result<Option<OfficeImportJobView>, OfficeError> {
        Ok(self.fetch_job(org_id, job_id).await?.map(|job| job.view()))
    }

    /// Runs one queued job behind the semaphore and returns its settled view.
    ///
    /// Queue-wait timeout leaves the job `queued` (see module docs). A job that is already
    /// `running`, cancelled, or terminal when claimed is returned unchanged and the handler
    /// never runs. A handler error fails the job with the standard error mapping (`400`
    /// `invalid_request`, `413 payload_too_large`, `415 unsupported_media_type`, ...) and no
    /// internal text.
    pub async fn run_job(
        &self,
        org_id: Uuid,
        job_id: Uuid,
        handler: &dyn OfficeImportHandler,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let _permit = self.semaphore.acquire().await?;

        let claimed = self.claim(org_id, job_id).await?;
        let Some(job) = claimed else {
            // Claimed by someone else, cancelled, or already terminal: report current state.
            return self
                .get_job(org_id, job_id)
                .await?
                .ok_or(OfficeError::NotFound);
        };

        let outcome = handler.handle(&job).await;
        self.finish(org_id, job_id, outcome).await
    }

    /// Cancels a `queued` or `running` job: terminal `cancelled`, source reservation
    /// released and `blob.reclaim` scheduled in the same transaction. Cancelling an already
    /// terminal job is an idempotent no-op that returns the job unchanged; an unknown or
    /// cross-org id is [`OfficeError::NotFound`].
    pub async fn cancel_job(
        &self,
        org_id: Uuid,
        job_id: Uuid,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let mut tx = begin_request(&self.pool).await?;
        let job = lock_job(&mut tx, org_id, job_id).await?;
        let Some(job) = job else {
            return Err(OfficeError::NotFound);
        };
        if job.status.is_terminal() {
            return Ok(job.view());
        }
        sqlx::query(
            "UPDATE office_import_jobs \
             SET status = 'cancelled', finished_at = now(), updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(job_id)
        .execute(&mut *tx)
        .await?;
        self.release_source(&mut tx, org_id, job.source_blob_id)
            .await?;
        let settled = lock_job(&mut tx, org_id, job_id)
            .await?
            .ok_or(OfficeError::NotFound)?;
        tx.commit().await?;
        Ok(settled.view())
    }

    /// Moves `queued -> running` under the row lock. `None` means the job was not claimable
    /// (missing, already running, cancelled, or terminal); callers re-read for the view.
    async fn claim(
        &self,
        org_id: Uuid,
        job_id: Uuid,
    ) -> Result<Option<OfficeImportJob>, OfficeError> {
        let mut tx = begin_request(&self.pool).await?;
        let job = lock_job(&mut tx, org_id, job_id).await?;
        let Some(job) = job else {
            return Ok(None);
        };
        if job.status != OfficeImportJobStatus::Queued {
            return Ok(None);
        }
        sqlx::query(
            "UPDATE office_import_jobs \
             SET status = 'running', started_at = now(), updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(job_id)
        .execute(&mut *tx)
        .await?;
        let claimed = lock_job(&mut tx, org_id, job_id).await?;
        tx.commit().await?;
        Ok(claimed)
    }

    /// Settles a claimed job from its handler outcome, in the atomic terminal transaction
    /// described at module level. A job cancelled while the handler ran is already terminal
    /// here: its view is returned and nothing is released a second time.
    async fn finish(
        &self,
        org_id: Uuid,
        job_id: Uuid,
        outcome: Result<Option<Uuid>, OfficeError>,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let mut tx = begin_request(&self.pool).await?;
        let job = lock_job(&mut tx, org_id, job_id).await?;
        let Some(job) = job else {
            return Err(OfficeError::NotFound);
        };
        if job.status != OfficeImportJobStatus::Running {
            return Ok(job.view());
        }
        match outcome {
            Ok(result_asset_id) => {
                sqlx::query(
                    "UPDATE office_import_jobs \
                     SET status = 'succeeded', result_asset_id = $3, \
                         finished_at = now(), updated_at = now() \
                     WHERE org_id = $1 AND id = $2",
                )
                .bind(org_id)
                .bind(job_id)
                .bind(result_asset_id)
                .execute(&mut *tx)
                .await?;
            }
            Err(err) => {
                let (code, message, status) = (err.code(), err.public_message(), err.status());
                sqlx::query(
                    "UPDATE office_import_jobs \
                     SET status = 'failed', error_code = $3, error_message = $4, \
                         error_status = $5, finished_at = now(), updated_at = now() \
                     WHERE org_id = $1 AND id = $2",
                )
                .bind(org_id)
                .bind(job_id)
                .bind(code)
                .bind(message)
                .bind(i16::try_from(status).unwrap_or(500))
                .execute(&mut *tx)
                .await?;
            }
        }
        self.release_source(&mut tx, org_id, job.source_blob_id)
            .await?;
        let settled = lock_job(&mut tx, org_id, job_id)
            .await?
            .ok_or(OfficeError::NotFound)?;
        tx.commit().await?;
        Ok(settled.view())
    }

    /// Releases the source reservation and schedules its reclaim. Only ever called inside
    /// the transaction that just moved the job to a terminal state under the row lock.
    async fn release_source(
        &self,
        tx: &mut PgConnection,
        org_id: Uuid,
        source_blob_id: Uuid,
    ) -> Result<(), OfficeError> {
        self.quota_guard.release(tx, org_id, source_blob_id).await?;
        schedule_blob_reclaim(tx, org_id, source_blob_id).await?;
        Ok(())
    }

    async fn fetch_job(
        &self,
        org_id: Uuid,
        job_id: Uuid,
    ) -> Result<Option<OfficeImportJob>, OfficeError> {
        // The column list is a fixed constant; values stay bound parameters.
        let row = sqlx::query(AssertSqlSafe(format!(
            "SELECT {JOB_COLUMNS} FROM office_import_jobs WHERE org_id = $1 AND id = $2"
        )))
        .bind(org_id)
        .bind(job_id)
        .fetch_optional(&self.pool)
        .await?;
        match row {
            Some(row) => Ok(Some(job_from_row(row)?)),
            None => Ok(None),
        }
    }
}

/// Locks one job row `FOR UPDATE` in the caller's transaction, org-scoped.
async fn lock_job(
    tx: &mut PgConnection,
    org_id: Uuid,
    job_id: Uuid,
) -> Result<Option<OfficeImportJob>, OfficeError> {
    // The column list is a fixed constant; values stay bound parameters.
    let row = sqlx::query(AssertSqlSafe(format!(
        "SELECT {JOB_COLUMNS} FROM office_import_jobs \
         WHERE org_id = $1 AND id = $2 FOR UPDATE"
    )))
    .bind(org_id)
    .bind(job_id)
    .fetch_optional(&mut *tx)
    .await?;
    match row {
        Some(row) => Ok(Some(job_from_row(row)?)),
        None => Ok(None),
    }
}

fn job_from_row(row: PgRow) -> Result<OfficeImportJob, OfficeError> {
    let status_raw: String = row.try_get("status")?;
    let status = OfficeImportJobStatus::parse(&status_raw)
        .ok_or_else(|| OfficeError::Internal("unknown office import job status".to_owned()))?;
    Ok(OfficeImportJob {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        created_by: row.try_get("created_by")?,
        source_blob_id: row.try_get("source_blob_id")?,
        format: row.try_get("format")?,
        target_space_id: row.try_get("target_space_id")?,
        status,
        result_asset_id: row.try_get("result_asset_id")?,
        error_code: row.try_get("error_code")?,
        error_message: row.try_get("error_message")?,
        error_status: row.try_get("error_status")?,
        request_id: row.try_get("request_id")?,
        created_at_ms: row.try_get("created_ms")?,
        updated_at_ms: row.try_get("updated_ms")?,
        started_at_ms: row.try_get("started_ms")?,
        finished_at_ms: row.try_get("finished_ms")?,
    })
}
