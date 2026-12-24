//! The import job service: run, settle and cancel. Queuing and reads are in `queue`, claims and
//! lease recovery in `claim`.
//!
//! Lock order in every mutating transaction is one global order: `organizations
//! FOR KEY SHARE`, then what the handler creates into (the target Space), then
//! `workspace_org_storage` (through the quota guard), then `blobs`, then the job row. Taking
//! the org row first matches org deletion's cascade order, and Space before storage matches
//! the canonical workspace lock order, so no deadlock opens between a job transaction, an
//! attach, a quota release and a blob delete.
//!
//! Terminal transitions are the delicate part. `succeeded`, `failed` and `cancelled` each
//! happen in one transaction that locks the job row, verifies the claim, writes the new
//! state, releases the source blob's reservation through [`BlobQuotaGuard::release`], and
//! schedules `blob.reclaim` through `achilles_blobs::schedule_blob_reclaim`. Because the
//! transition out of a non-terminal state happens under that lock exactly once, a cancel
//! racing a finish can never double-release the reservation or double-schedule the reclaim:
//! the loser sees a terminal row and changes nothing.
//!
//! Running is two-phase. `prepare` reads and parses outside any transaction (a panic there
//! settles the job `failed` instead of unwinding the worker) and is dropped when the job
//! leaves its claim. `commit` creates the asset inside the settlement transaction, after the
//! claim is verified, so if a cancel landed while `prepare` ran, `commit` is never called and
//! no orphaned asset exists. The claim is a lease (`lease_expires_at`): an expired `running`
//! lease goes back to `queued` or settles `failed`, and a stale worker whose claim no longer
//! matches cannot settle the job.
//!
//! [`OfficeImportService::run_job`] acquiring the semaphore first means a queue-wait timeout
//! (`503 unavailable`, `Retry-After: 10`) leaves the job `queued` and untouched — no state
//! was written and the source reservation stays held — so the caller may run it again later.

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::{BlobQuotaGuard, CommitSeam, schedule_blob_reclaim};
use achilles_db::begin_request;
use sqlx::types::Json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::claim::{Claim, ClaimedImport, requeue};
use super::handler::{OfficeImportHandler, PreparedImport, guarded_prepare, run_handler_commit};
use super::model::{OfficeImportJob, OfficeImportJobStatus, OfficeImportJobView};
use super::row::{lock_job, lock_org_key_share};
use crate::error::OfficeError;
use crate::semaphore::OfficeSemaphore;

/// How often a running job's claim is checked, so a cancel ends its work soon.
const CLAIM_CHECK_INTERVAL: Duration = Duration::from_secs(1);

/// Enqueues, runs, reads, cancels and recovers import jobs against PostgreSQL.
pub struct OfficeImportService {
    pool: PgPool,
    semaphore: Arc<OfficeSemaphore>,
    quota_guard: Arc<dyn BlobQuotaGuard>,
    lease_ttl: Duration,
    /// Claims a job gets before an expired lease fails it.
    lease_attempts: i16,
    /// Claims a job gets before a failure that is not the file's fails it.
    transient_attempts: i16,
    /// How long a job that was queued again waits for its next claim.
    retry_delay: Duration,
    commit_seam: Option<CommitSeam>,
}

impl OfficeImportService {
    /// `lease_ttl` bounds one `running` claim: past it, the job is recovered. A job gets one
    /// claim; see [`Self::retrying`].
    #[must_use]
    pub fn new(
        pool: PgPool,
        semaphore: Arc<OfficeSemaphore>,
        quota_guard: Arc<dyn BlobQuotaGuard>,
        lease_ttl: Duration,
    ) -> Self {
        Self {
            pool,
            semaphore,
            quota_guard,
            lease_ttl,
            lease_attempts: 1,
            transient_attempts: 1,
            retry_delay: Duration::ZERO,
            commit_seam: None,
        }
    }

    /// Lets a test lose the answer of a settlement's commit. Production never sets it.
    #[doc(hidden)]
    #[must_use]
    pub fn with_commit_seam_for_test(mut self, seam: CommitSeam) -> Self {
        self.commit_seam = Some(seam);
        self
    }

    /// Lets a test end a claim without waiting for the real lease.
    #[doc(hidden)]
    #[must_use]
    pub fn with_lease_for_test(mut self, lease_ttl: Duration) -> Self {
        self.lease_ttl = lease_ttl;
        self
    }

    /// Queues a job again when nothing was wrong with its file: once after an expired lease,
    /// which is a server that stopped, and twice after a failure that is not the file's: a
    /// child that somebody else killed, or object storage that did not answer.
    #[must_use]
    pub fn retrying(mut self) -> Self {
        self.lease_attempts = 2;
        self.transient_attempts = 3;
        self.retry_delay = Duration::from_secs(5);
        self
    }

    pub(super) fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub(super) fn semaphore(&self) -> &OfficeSemaphore {
        &self.semaphore
    }

    pub(super) fn quota_guard(&self) -> &dyn BlobQuotaGuard {
        self.quota_guard.as_ref()
    }

    pub(super) fn lease_ttl(&self) -> Duration {
        self.lease_ttl
    }

    pub(super) fn retry_delay(&self) -> Duration {
        self.retry_delay
    }

    pub(super) fn lease_attempts(&self) -> i16 {
        self.lease_attempts
    }

    /// Runs one queued (or expired-`running`) job behind the semaphore and returns its
    /// view.
    ///
    /// Queue-wait timeout leaves the job `queued` (see module docs). A job that is already
    /// claimed-`running`, cancelled, or terminal is returned unchanged and neither handler
    /// phase runs.
    pub async fn run_job(
        &self,
        org_id: Uuid,
        job_id: Uuid,
        handler: &dyn OfficeImportHandler,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let permit = self.semaphore.acquire().await?;
        let Some(job) = self.claim(org_id, job_id, Claim::Named).await? else {
            // Claimed by someone else, cancelled, or already terminal: report current state.
            return self
                .get_job(org_id, job_id)
                .await?
                .ok_or(OfficeError::NotFound);
        };
        let claimed = ClaimedImport {
            job,
            hold: Arc::new(permit),
        };
        self.run_claimed(claimed, handler).await
    }

    /// Runs both handler phases of a claimed job and returns its view.
    ///
    /// A `prepare` panic settles the job `failed` as `internal`. A handler error in any
    /// phase fails the job with the standard error mapping (`400 invalid_request`,
    /// `413 payload_too_large`, `415 unsupported_media_type`, ...) and no internal text;
    /// `commit` writes roll back to a savepoint first.
    pub async fn run_claimed(
        &self,
        claimed: ClaimedImport,
        handler: &dyn OfficeImportHandler,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let job = &claimed.job;
        let claim_id = job
            .claim_id
            .ok_or_else(|| OfficeError::Internal("claimed job has no claim id".to_owned()))?;
        let prepared = tokio::select! {
            prepared = guarded_prepare(handler, job) => prepared,
            left = self.claim_left(job, claim_id) => return left,
        };
        self.settle(job, claim_id, prepared, handler).await
    }

    /// Waits until the job is no longer under `claim_id`, which is a cancel or a recovery,
    /// and returns its view then.
    async fn claim_left(
        &self,
        job: &OfficeImportJob,
        claim_id: Uuid,
    ) -> Result<OfficeImportJobView, OfficeError> {
        loop {
            tokio::time::sleep(CLAIM_CHECK_INTERVAL).await;
            match self.find_job(job.org_id, job.id).await {
                Ok(Some(now)) if now.claim_id != Some(claim_id) => return Ok(now.view()),
                Ok(None) => return Err(OfficeError::NotFound),
                // A read that failed is tried again; the settlement checks the claim anyway.
                Ok(Some(_)) | Err(_) => {}
            }
        }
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
        if !lock_org_key_share(&mut tx, org_id).await? {
            return Err(OfficeError::NotFound);
        }
        self.quota_guard.lock_org_storage(&mut tx, org_id).await?;
        let job = lock_job(&mut tx, org_id, job_id).await?;
        let Some(job) = job else {
            return Err(OfficeError::NotFound);
        };
        if job.status.is_terminal() {
            return Ok(job.view());
        }
        sqlx::query(
            "UPDATE office_import_jobs \
             SET status = 'cancelled', finished_at = now(), lease_expires_at = NULL, \
                 claim_id = NULL, active_source_blob_id = NULL, updated_at = now() \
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

    /// Settles a claimed job: verifies the claim token under the locks, runs `commit`
    /// inside the settlement transaction on the success path, and lands exactly one
    /// terminal transition with its release, or queues it again. A job cancelled or
    /// reclaimed while `prepare` ran is returned unchanged here, `commit` never called.
    async fn settle(
        &self,
        claimed: &OfficeImportJob,
        claim_id: Uuid,
        mut prepared: Result<PreparedImport, OfficeError>,
        handler: &dyn OfficeImportHandler,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let (org_id, job_id) = (claimed.org_id, claimed.id);
        let mut tx = begin_request(&self.pool).await?;
        if !lock_org_key_share(&mut tx, org_id).await? {
            return Err(OfficeError::NotFound);
        }
        if prepared.is_ok() {
            match handler.lock_target(&mut tx, claimed).await {
                Ok(()) => {}
                Err(err @ OfficeError::Internal(_)) => {
                    log_internal_failure(claimed, &err);
                    return Err(err);
                }
                Err(err) => prepared = Err(err),
            }
        }
        self.quota_guard.lock_org_storage(&mut tx, org_id).await?;
        let job = lock_job(&mut tx, org_id, job_id).await?;
        let Some(job) = job else {
            return Err(OfficeError::NotFound);
        };
        let claim_matches =
            job.status == OfficeImportJobStatus::Running && job.claim_id == Some(claim_id);
        if !claim_matches {
            return Ok(job.view());
        }
        let expired: bool = sqlx::query_scalar(
            "SELECT lease_expires_at <= clock_timestamp() \
             FROM office_import_jobs WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(job_id)
        .fetch_one(&mut *tx)
        .await?;
        if expired {
            // Our claim is live but its lease ran out during prepare: settle nothing and
            // release nothing. Recovery (or a fresh reclaim) owns the job from here.
            let err = OfficeError::Internal("office import job lease expired".to_owned());
            log_internal_failure(&job, &err);
            tracing::warn!(
                org_id = %org_id,
                job_id = %job_id,
                request_id = %job.request_id,
                "office import job lease expired at settlement; left for recovery"
            );
            return Err(err);
        }
        match prepared {
            // The child was killed from outside, or object storage did not give the source:
            // nothing says the file caused it.
            Err(OfficeError::Overloaded { .. }) if job.attempts < self.transient_attempts => {
                requeue(&mut tx, &job).await?;
            }
            Err(err) => {
                self.fail_in_tx(&mut tx, &job, &err).await?;
                self.release_source(&mut tx, org_id, job.source_blob_id)
                    .await?;
            }
            Ok(prepared) => {
                // Before `commit`, so the source's bytes do not count against the asset it
                // becomes. A failed `commit` keeps the release.
                self.release_source(&mut tx, org_id, job.source_blob_id)
                    .await?;
                let dropped = Json(prepared.dropped().to_vec());
                match run_handler_commit(&mut tx, handler, &job, prepared).await {
                    Ok(result_asset_id) => {
                        sqlx::query(
                            "UPDATE office_import_jobs \
                             SET status = 'succeeded', result_asset_id = $3, dropped = $4, \
                                 finished_at = now(), lease_expires_at = NULL, \
                                 claim_id = NULL, active_source_blob_id = NULL, \
                                 updated_at = now() \
                             WHERE org_id = $1 AND id = $2",
                        )
                        .bind(org_id)
                        .bind(job_id)
                        .bind(result_asset_id)
                        .bind(dropped)
                        .execute(&mut *tx)
                        .await?;
                    }
                    Err(err) => {
                        self.fail_in_tx(&mut tx, &job, &err).await?;
                    }
                }
            }
        }
        let settled = lock_job(&mut tx, org_id, job_id)
            .await?
            .ok_or(OfficeError::NotFound)?;
        match &self.commit_seam {
            Some(seam) => seam(tx).await?,
            None => tx.commit().await?,
        }
        Ok(settled.view())
    }

    /// Writes the `failed` terminal state in the caller's transaction: the standard code,
    /// status and static public message only (internal causes are logged, never stored).
    pub(super) async fn fail_in_tx(
        &self,
        tx: &mut PgConnection,
        job: &OfficeImportJob,
        err: &OfficeError,
    ) -> Result<(), OfficeError> {
        log_internal_failure(job, err);
        sqlx::query(
            "UPDATE office_import_jobs \
             SET status = 'failed', error_code = $3, error_message = $4, \
                 error_status = $5, finished_at = now(), lease_expires_at = NULL, \
                 claim_id = NULL, active_source_blob_id = NULL, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(job.org_id)
        .bind(job.id)
        .bind(err.code())
        .bind(err.public_message())
        .bind(i16::try_from(err.status()).unwrap_or(500))
        .execute(&mut *tx)
        .await?;
        Ok(())
    }

    /// Releases the source reservation and schedules its reclaim. Only ever called inside
    /// the transaction that moves the job to a terminal state under the row lock.
    pub(super) async fn release_source(
        &self,
        tx: &mut PgConnection,
        org_id: Uuid,
        source_blob_id: Uuid,
    ) -> Result<(), OfficeError> {
        self.quota_guard.release(tx, org_id, source_blob_id).await?;
        schedule_blob_reclaim(tx, org_id, source_blob_id).await?;
        Ok(())
    }
}

/// Logs an internal settlement cause once, where it becomes the stored public failure.
fn log_internal_failure(job: &OfficeImportJob, err: &OfficeError) {
    if let OfficeError::Internal(cause) = err {
        tracing::error!(
            org_id = %job.org_id,
            job_id = %job.id,
            request_id = %job.request_id,
            error = %cause,
            "office import job failed"
        );
    }
}
