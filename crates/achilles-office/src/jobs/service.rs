//! The import job service: enqueue, run, read, cancel and lease recovery, org-scoped.
//!
//! Lock order in every mutating transaction is one global order: `organizations
//! FOR KEY SHARE`, then `workspace_org_storage` (through the quota guard), then `blobs`,
//! then the job row. Taking the org row first matches org deletion's cascade order, and
//! the org-storage row second matches the canonical workspace lock order, so no three-way
//! deadlock opens between a job transaction, a quota release and a blob delete.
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
//! settles the job `failed` instead of unwinding the worker). `commit` creates the asset
//! inside the settlement transaction, after the claim is verified — so if a cancel landed
//! while `prepare` ran, `commit` is never called and no orphaned asset exists. The claim is
//! a lease (`lease_expires_at`): an expired `running` lease can be reclaimed by a new claim
//! or settled `failed` by [`OfficeImportService::recover_expired_running_jobs`], and a stale
//! worker whose lease no longer matches cannot settle the job.
//!
//! [`OfficeImportService::run_job`] acquiring the semaphore first means a queue-wait timeout
//! (`503 unavailable`, `Retry-After: 10`) leaves the job `queued` and untouched — no state
//! was written and the source reservation stays held — so the caller may run it again later.

use std::any::Any;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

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

/// The output of [`OfficeImportHandler::prepare`], carried into
/// [`OfficeImportHandler::commit`]. Opaque by design: only the handler that prepared it
/// reads it back, usually via [`PreparedImport::into_inner`] and `downcast`.
pub struct PreparedImport {
    inner: Box<dyn Any + Send>,
}

impl PreparedImport {
    #[must_use]
    pub fn new<T: Any + Send>(value: T) -> Self {
        Self {
            inner: Box::new(value),
        }
    }

    #[must_use]
    pub fn into_inner(self) -> Box<dyn Any + Send> {
        self.inner
    }
}

/// The work one import job runs, in two phases so asset creation is atomic with settlement.
///
/// `prepare` reads the source blob and runs the safety guard outside the settlement
/// transaction; it must not create assets. `commit` runs inside that transaction (claim
/// verified, locks held) and creates the result asset, returning its id; an error there
/// rolls its writes back to a savepoint and settles the job `failed`.
pub trait OfficeImportHandler: Send + Sync {
    fn prepare<'a>(
        &'a self,
        job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>>;

    fn commit<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        job: &'a OfficeImportJob,
        prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>>;
}

/// Enqueues, runs, reads, cancels and recovers import jobs against PostgreSQL.
pub struct OfficeImportService {
    pool: PgPool,
    semaphore: Arc<OfficeSemaphore>,
    quota_guard: Arc<dyn BlobQuotaGuard>,
    lease_ttl: Duration,
}

const JOB_COLUMNS: &str = "id, org_id, created_by, source_blob_id, format, target_space_id, \
    status, result_asset_id, error_code, error_message, error_status, request_id, \
    trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_ms, \
    trunc(extract(epoch FROM updated_at) * 1000)::bigint AS updated_ms, \
    trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_ms, \
    trunc(extract(epoch FROM finished_at) * 1000)::bigint AS finished_ms, \
    trunc(extract(epoch FROM lease_expires_at) * 1000)::bigint AS lease_ms, \
    claim_id, active_source_blob_id";

const UNIQUE_VIOLATION: &str = "23505";

impl OfficeImportService {
    /// `lease_ttl` bounds one `running` claim: past it, another claim may take the job and
    /// [`Self::recover_expired_running_jobs`] may settle it.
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
        }
    }

    /// Creates a `queued` job and returns its view, suitable for HTTP `202 Accepted`.
    ///
    /// The source blob must exist in the org, be `ready`, and have been uploaded by
    /// `created_by`: a missing, foreign or other user's blob is `404 not_found` (existence
    /// is never leaked across owners), a not-ready blob is `409 conflict`, and a blob that
    /// already has a job in this org is also `409 conflict` (one job per source blob).
    pub async fn enqueue_job(
        &self,
        org_id: Uuid,
        created_by: Uuid,
        source_blob_id: Uuid,
        format: OfficeFormat,
        target_space_id: Option<Uuid>,
        request_id: &str,
    ) -> Result<OfficeImportJobView, OfficeError> {
        let mut tx = begin_request(&self.pool).await?;
        if !lock_org_key_share(&mut tx, org_id).await? {
            return Err(OfficeError::NotFound);
        }
        self.quota_guard.lock_org_storage(&mut tx, org_id).await?;
        let blob = sqlx::query(
            "SELECT uploaded_by, status FROM blobs \
             WHERE org_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(org_id)
        .bind(source_blob_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(blob) = blob else {
            return Err(OfficeError::NotFound);
        };
        let uploaded_by: Option<Uuid> = blob.try_get("uploaded_by")?;
        let status: String = blob.try_get("status")?;
        if uploaded_by != Some(created_by) {
            return Err(OfficeError::NotFound);
        }
        if status != "ready" {
            return Err(OfficeError::Conflict);
        }
        let id = Uuid::now_v7();
        let inserted = sqlx::query(
            "INSERT INTO office_import_jobs \
             (id, org_id, created_by, source_blob_id, format, target_space_id, status, request_id, \
              active_source_blob_id) \
             VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $4)",
        )
        .bind(id)
        .bind(org_id)
        .bind(created_by)
        .bind(source_blob_id)
        .bind(format.as_str())
        .bind(target_space_id)
        .bind(request_id)
        .execute(&mut *tx)
        .await;
        match inserted {
            Ok(_) => {}
            // The one-job-per-source unique constraint: a duplicate claim is a conflict,
            // settled here without the driver text ever reaching a client.
            Err(sqlx::Error::Database(ref db))
                if db.code().as_deref() == Some(UNIQUE_VIOLATION) =>
            {
                return Err(OfficeError::Conflict);
            }
            Err(err) => return Err(OfficeError::from(err)),
        }
        let job = lock_job(&mut tx, org_id, id)
            .await?
            .ok_or(OfficeError::Internal("enqueued job vanished".to_owned()))?;
        tx.commit().await?;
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

    /// Runs one queued (or expired-`running`) job behind the semaphore and returns its
    /// settled view.
    ///
    /// Queue-wait timeout leaves the job `queued` (see module docs). A job that is already
    /// claimed-`running`, cancelled, or terminal is returned unchanged and neither handler
    /// phase runs. A `prepare` panic settles the job `failed` as `internal`. A handler
    /// error in either phase fails the job with the standard error mapping (`400`
    /// `invalid_request`, `413 payload_too_large`, `415 unsupported_media_type`, ...) and no
    /// internal text; `commit` writes roll back to a savepoint first.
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
        let claim_id = job
            .claim_id
            .ok_or_else(|| OfficeError::Internal("claimed job has no claim id".to_owned()))?;

        // The construction call itself is guarded too: a handler that panics before
        // returning its future settles exactly like one that panics while polling.
        let constructed =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler.prepare(&job)));
        let prepared_outcome = match constructed {
            Err(_panicked) => Err(OfficeError::Internal(
                "office import handler panicked during prepare".to_owned(),
            )),
            Ok(future) => {
                let prepared_future = CatchUnwind {
                    inner: Box::pin(future),
                };
                match prepared_future.await {
                    Ok(Ok(prepared)) => Ok(prepared),
                    Ok(Err(err)) => Err(err),
                    Err(_panicked) => Err(OfficeError::Internal(
                        "office import handler panicked during prepare".to_owned(),
                    )),
                }
            }
        };
        self.settle(org_id, job_id, claim_id, prepared_outcome, handler)
            .await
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

    /// Settles every `running` job in the org whose lease has expired as `failed`
    /// (`internal`, the static public message), releasing each source reservation and
    /// scheduling its `blob.reclaim` in the same transaction. Returns how many settled.
    /// A worker still finishing one of those jobs afterwards finds its claim token stale
    /// and changes nothing.
    pub async fn recover_expired_running_jobs(&self, org_id: Uuid) -> Result<u64, OfficeError> {
        let mut tx = begin_request(&self.pool).await?;
        if !lock_org_key_share(&mut tx, org_id).await? {
            return Err(OfficeError::NotFound);
        }
        self.quota_guard.lock_org_storage(&mut tx, org_id).await?;
        // The column list is a fixed constant; values stay bound parameters.
        let rows = sqlx::query(AssertSqlSafe(format!(
            "SELECT {JOB_COLUMNS} FROM office_import_jobs \
             WHERE org_id = $1 AND status = 'running' AND lease_expires_at <= clock_timestamp() \
             ORDER BY id FOR UPDATE"
        )))
        .bind(org_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut settled: u64 = 0;
        for row in rows {
            let job = job_from_row(row)?;
            let err = OfficeError::Internal("office import job lease expired".to_owned());
            self.fail_in_tx(&mut tx, &job, &err).await?;
            self.release_source(&mut tx, org_id, job.source_blob_id)
                .await?;
            settled += 1;
        }
        tx.commit().await?;
        Ok(settled)
    }

    /// Moves `queued -> running`, or reclaims a `running` job whose lease has expired
    /// against the live clock, stamping a fresh `claim_id` and lease in the same update.
    /// `None` means the job was not claimable (missing, live-`running`, cancelled, or
    /// terminal); callers re-read for the view.
    async fn claim(
        &self,
        org_id: Uuid,
        job_id: Uuid,
    ) -> Result<Option<OfficeImportJob>, OfficeError> {
        let mut tx = begin_request(&self.pool).await?;
        if !lock_org_key_share(&mut tx, org_id).await? {
            return Ok(None);
        }
        self.quota_guard.lock_org_storage(&mut tx, org_id).await?;
        let claim_id = Uuid::now_v7();
        let updated = sqlx::query(
            "UPDATE office_import_jobs \
             SET status = 'running', started_at = clock_timestamp(), claim_id = $3, \
                 lease_expires_at = clock_timestamp() + make_interval(secs => $4), \
                 updated_at = clock_timestamp() \
             WHERE org_id = $1 AND id = $2 \
               AND (status = 'queued' \
                    OR (status = 'running' AND lease_expires_at <= clock_timestamp()))",
        )
        .bind(org_id)
        .bind(job_id)
        .bind(claim_id)
        .bind(self.lease_ttl.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok(None);
        }
        let claimed = lock_job(&mut tx, org_id, job_id).await?;
        tx.commit().await?;
        Ok(claimed)
    }

    /// Settles a claimed job: verifies the claim token under the locks, runs `commit`
    /// inside the settlement transaction on the success path, and lands exactly one
    /// terminal transition with its release. A job cancelled or reclaimed while `prepare`
    /// ran is returned unchanged here — `commit` is never called for it.
    async fn settle(
        &self,
        org_id: Uuid,
        job_id: Uuid,
        claim_id: Uuid,
        prepared_outcome: Result<PreparedImport, OfficeError>,
        handler: &dyn OfficeImportHandler,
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
        match prepared_outcome {
            Err(err) => {
                self.fail_in_tx(&mut tx, &job, &err).await?;
            }
            Ok(prepared) => match run_handler_commit(&mut tx, handler, &job, prepared).await {
                Ok(result_asset_id) => {
                    sqlx::query(
                        "UPDATE office_import_jobs \
                             SET status = 'succeeded', result_asset_id = $3, \
                                 finished_at = now(), lease_expires_at = NULL, \
                                 claim_id = NULL, active_source_blob_id = NULL, \
                                 updated_at = now() \
                             WHERE org_id = $1 AND id = $2",
                    )
                    .bind(org_id)
                    .bind(job_id)
                    .bind(result_asset_id)
                    .execute(&mut *tx)
                    .await?;
                }
                Err(err) => {
                    self.fail_in_tx(&mut tx, &job, &err).await?;
                }
            },
        }
        self.release_source(&mut tx, org_id, job.source_blob_id)
            .await?;
        let settled = lock_job(&mut tx, org_id, job_id)
            .await?
            .ok_or(OfficeError::NotFound)?;
        tx.commit().await?;
        Ok(settled.view())
    }

    /// Writes the `failed` terminal state in the caller's transaction: the standard code,
    /// status and static public message only (internal causes are logged, never stored).
    async fn fail_in_tx(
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

/// Runs the handler's `commit` behind a savepoint: a domain error rolls its writes back
/// before the job is settled `failed` in the same transaction.
async fn run_handler_commit(
    tx: &mut PgConnection,
    handler: &dyn OfficeImportHandler,
    job: &OfficeImportJob,
    prepared: PreparedImport,
) -> Result<Uuid, OfficeError> {
    sqlx::query("SAVEPOINT office_commit")
        .execute(&mut *tx)
        .await?;
    // UFCS on purpose: the request-transaction scan reads `.commit(` as a transaction
    // commit, and the savepoint release must follow this handler call.
    match OfficeImportHandler::commit(handler, &mut *tx, job, prepared).await {
        Ok(asset_id) => {
            sqlx::query("RELEASE SAVEPOINT office_commit")
                .execute(&mut *tx)
                .await?;
            Ok(asset_id)
        }
        Err(err) => {
            sqlx::query("ROLLBACK TO SAVEPOINT office_commit")
                .execute(&mut *tx)
                .await?;
            Err(err)
        }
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

/// Takes the organization row `FOR KEY SHARE` in the caller's transaction — first, ahead
/// of every job and blob lock. Returns whether the org exists.
async fn lock_org_key_share(tx: &mut PgConnection, org_id: Uuid) -> Result<bool, OfficeError> {
    let found: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM organizations WHERE id = $1 FOR KEY SHARE")
            .bind(org_id)
            .fetch_optional(&mut *tx)
            .await?;
    Ok(found.is_some())
}

/// A future that turns a panic during polling into `Err(payload)` instead of unwinding the
/// worker. `Pin<Box<F>>` is always `Unpin`, so the projection needs no unsafe code. This
/// replaces `FutureExt::catch_unwind`, which would need a dependency this crate must not add.
struct CatchUnwind<F: Future> {
    inner: Pin<Box<F>>,
}

impl<F: Future> Future for CatchUnwind<F> {
    type Output = Result<F::Output, Box<dyn Any + Send>>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            this.inner.as_mut().poll(cx)
        })) {
            Ok(poll) => poll.map(Ok),
            Err(payload) => Poll::Ready(Err(payload)),
        }
    }
}

/// Locks one job row `FOR UPDATE` in the caller's transaction, org-scoped. Callers take
/// the organization row first (see module docs).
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
        lease_expires_at_ms: row.try_get("lease_ms")?,
        claim_id: row.try_get("claim_id")?,
        active_source_blob_id: row.try_get("active_source_blob_id")?,
    })
}
