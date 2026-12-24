//! Moving a job to `running`, and settling the claims whose lease ran out.

use std::sync::Arc;

use achilles_db::begin_request;
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::model::OfficeImportJob;
use super::row::{JOB_COLUMNS, job_from_row, lock_job, lock_org_key_share};
use super::service::OfficeImportService;
use crate::error::OfficeError;
use crate::semaphore::OfficePermit;

/// How often [`OfficeImportService::claim_next`] tries again after another process took its pick.
const CLAIM_TRIES: usize = 3;

/// A claimed job with the slot it runs in.
pub struct ClaimedImport {
    pub job: OfficeImportJob,
    /// The slot. Whatever still works for the job holds a clone, so the slot stays taken
    /// until that work ends.
    pub hold: Arc<OfficePermit>,
}

/// Which jobs a claim may take.
#[derive(Clone, Copy)]
pub(super) enum Claim<'a> {
    /// This job, queued or with an expired lease.
    Named,
    /// This job, queued, in one of these formats, and only while its person has no running job.
    Next(&'a [String]),
}

impl OfficeImportService {
    /// Claims the oldest queued job, over all organizations, that has one of `formats` and
    /// whose person has no running job. `None` when there is none or every slot is taken.
    ///
    /// Another format waits for a server that imports it, as during a deploy. A job that was
    /// queued again waits a few seconds, so what failed has time to pass.
    ///
    /// One running job per person is about fairness, not a guarantee: two servers that claim
    /// at the same moment may start two. What protects the machine is the semaphore, which
    /// bounds the children of the whole server.
    pub async fn claim_next(&self, formats: &[&str]) -> Result<Option<ClaimedImport>, OfficeError> {
        if formats.is_empty() {
            return Ok(None);
        }
        let formats: Vec<String> = formats.iter().map(|&format| format.to_owned()).collect();
        let Some(permit) = self.semaphore().try_acquire() else {
            return Ok(None);
        };
        for _ in 0..CLAIM_TRIES {
            let next = sqlx::query(
                "SELECT org_id, id FROM office_import_jobs AS job \
                 WHERE job.status = 'queued' AND job.format = ANY($1) \
                   AND (job.attempts = 0 \
                        OR job.updated_at <= clock_timestamp() - make_interval(secs => $2)) \
                   AND NOT EXISTS ( \
                     SELECT 1 FROM office_import_jobs AS busy \
                     WHERE busy.created_by = job.created_by AND busy.status = 'running') \
                 ORDER BY job.created_at, job.id LIMIT 1",
            )
            .bind(&formats)
            .bind(self.retry_delay().as_secs_f64())
            .fetch_optional(self.pool())
            .await?;
            let Some(next) = next else {
                return Ok(None);
            };
            let claimed = self
                .claim(
                    next.try_get("org_id")?,
                    next.try_get("id")?,
                    Claim::Next(&formats),
                )
                .await?;
            if let Some(job) = claimed {
                return Ok(Some(ClaimedImport {
                    job,
                    hold: Arc::new(permit),
                }));
            }
        }
        Ok(None)
    }

    /// Stamps a fresh `claim_id` and lease and counts the attempt, in one update. `None`
    /// means the job was not claimable; callers re-read for the view.
    pub(super) async fn claim(
        &self,
        org_id: Uuid,
        job_id: Uuid,
        claim: Claim<'_>,
    ) -> Result<Option<OfficeImportJob>, OfficeError> {
        let formats = match claim {
            Claim::Named => None,
            Claim::Next(formats) => Some(formats),
        };
        let mut tx = begin_request(self.pool()).await?;
        if !lock_org_key_share(&mut tx, org_id).await? {
            return Ok(None);
        }
        self.quota_guard().lock_org_storage(&mut tx, org_id).await?;
        let claim_id = Uuid::now_v7();
        let updated = sqlx::query(
            "UPDATE office_import_jobs AS job \
             SET status = 'running', started_at = clock_timestamp(), claim_id = $3, \
                 lease_expires_at = clock_timestamp() + make_interval(secs => $4), \
                 attempts = attempts + 1, updated_at = clock_timestamp() \
             WHERE job.org_id = $1 AND job.id = $2 \
               AND (job.status = 'queued' \
                    OR (NOT $5 AND job.status = 'running' \
                        AND job.lease_expires_at <= clock_timestamp())) \
               AND NOT ($5 AND EXISTS ( \
                     SELECT 1 FROM office_import_jobs AS busy \
                     WHERE busy.created_by = job.created_by AND busy.status = 'running')) \
               AND (NOT $5 OR job.format = ANY($6))",
        )
        .bind(org_id)
        .bind(job_id)
        .bind(claim_id)
        .bind(self.lease_ttl().as_secs_f64())
        .bind(formats.is_some())
        .bind(formats)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok(None);
        }
        let claimed = lock_job(&mut tx, org_id, job_id).await?;
        tx.commit().await?;
        Ok(claimed)
    }

    /// Gives the claim `claim_id` a fresh lease, for work that may take longer than one. `false`
    /// when the job no longer runs under it, after a cancel or a recovery.
    ///
    /// A transaction of its own that holds the job row and no other lock.
    pub async fn extend_claim(
        &self,
        org_id: Uuid,
        job_id: Uuid,
        claim_id: Uuid,
    ) -> Result<bool, OfficeError> {
        let mut tx = begin_request(self.pool()).await?;
        let extended = sqlx::query(
            "UPDATE office_import_jobs \
             SET lease_expires_at = clock_timestamp() + make_interval(secs => $4) \
             WHERE org_id = $1 AND id = $2 AND claim_id = $3 AND status = 'running'",
        )
        .bind(org_id)
        .bind(job_id)
        .bind(claim_id)
        .bind(self.lease_ttl().as_secs_f64())
        .execute(&mut *tx)
        .await?;
        if extended.rows_affected() == 0 {
            return Ok(false);
        }
        tx.commit().await?;
        Ok(true)
    }

    /// [`Self::recover_expired_running_jobs`] for every organization that has an expired
    /// claim.
    pub async fn recover_expired(&self) -> Result<u64, OfficeError> {
        // Read without locks; each organization is then locked and read again.
        let orgs: Vec<Uuid> = sqlx::query_scalar(
            "SELECT DISTINCT org_id FROM office_import_jobs \
             WHERE status = 'running' AND lease_expires_at <= clock_timestamp()",
        )
        .fetch_all(self.pool())
        .await?;
        let mut recovered: u64 = 0;
        for org_id in orgs {
            match self.recover_expired_running_jobs(org_id).await {
                Ok(count) => recovered += count,
                // Deleted since the read above.
                Err(OfficeError::NotFound) => {}
                Err(err) => return Err(err),
            }
        }
        Ok(recovered)
    }

    /// Ends every claim in the org whose lease has expired. A job with attempts left goes back
    /// to `queued`; the others settle `failed` (`internal`, the static public message), with
    /// their source released and its `blob.reclaim` scheduled in the same transaction.
    /// Returns how many claims ended. A worker still finishing one of those jobs afterwards
    /// finds its claim token stale and changes nothing.
    pub async fn recover_expired_running_jobs(&self, org_id: Uuid) -> Result<u64, OfficeError> {
        let mut tx = begin_request(self.pool()).await?;
        if !lock_org_key_share(&mut tx, org_id).await? {
            return Err(OfficeError::NotFound);
        }
        self.quota_guard().lock_org_storage(&mut tx, org_id).await?;
        // The column list is a fixed constant; values stay bound parameters.
        let rows = sqlx::query(AssertSqlSafe(format!(
            "SELECT {JOB_COLUMNS} FROM office_import_jobs \
             WHERE org_id = $1 AND status = 'running' AND lease_expires_at <= clock_timestamp() \
             ORDER BY id FOR UPDATE"
        )))
        .bind(org_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut recovered: u64 = 0;
        for row in rows {
            let job = job_from_row(row)?;
            if job.attempts < self.lease_attempts() {
                requeue(&mut tx, &job).await?;
            } else {
                let err = OfficeError::Internal("office import job lease expired".to_owned());
                self.fail_in_tx(&mut tx, &job, &err).await?;
                self.release_source(&mut tx, org_id, job.source_blob_id)
                    .await?;
            }
            recovered += 1;
        }
        tx.commit().await?;
        Ok(recovered)
    }
}

/// Puts a claimed job back in the queue, its source kept. The attempt stays counted.
pub(super) async fn requeue(
    tx: &mut PgConnection,
    job: &OfficeImportJob,
) -> Result<(), OfficeError> {
    tracing::warn!(
        org_id = %job.org_id,
        job_id = %job.id,
        request_id = %job.request_id,
        attempts = job.attempts,
        "office import job queued again"
    );
    sqlx::query(
        "UPDATE office_import_jobs \
         SET status = 'queued', started_at = NULL, lease_expires_at = NULL, claim_id = NULL, \
             updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(job.org_id)
    .bind(job.id)
    .execute(&mut *tx)
    .await?;
    Ok(())
}
