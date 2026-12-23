//! Queuing a job and reading jobs and their source files.

use std::time::Duration;

use achilles_db::begin_request;
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::model::{OfficeImportJob, OfficeImportJobView};
use super::row::{JOB_COLUMNS, job_from_row, lock_job, lock_org_key_share};
use super::service::OfficeImportService;
use crate::error::OfficeError;
use crate::format::OfficeFormat;

/// The most imports of one person that may wait at once.
const MAX_QUEUED_PER_PERSON: i64 = 10;
const QUEUE_FULL_RETRY_SECS: u64 = 30;
/// How long a source that lost its reservation is reserved again for.
const SOURCE_RESERVATION: Duration = Duration::from_secs(3600);

const UNIQUE_VIOLATION: &str = "23505";

/// A job to queue. The caller has checked the person's right to add to the target.
#[derive(Clone, Debug)]
pub struct NewImport {
    pub org_id: Uuid,
    pub created_by: Uuid,
    pub source_blob_id: Uuid,
    pub format: OfficeFormat,
    pub target_space_id: Option<Uuid>,
    /// The title of the asset the job creates.
    pub title: String,
    pub request_id: String,
}

/// The upload a job reads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceBlob {
    pub uploaded_by: Option<Uuid>,
    pub ready: bool,
    pub size_bytes: i64,
    pub filename: String,
    /// Set once the upload is ready.
    pub storage_key: Option<String>,
}

impl OfficeImportService {
    /// [`Self::enqueue`] without a title.
    pub async fn enqueue_job(
        &self,
        org_id: Uuid,
        created_by: Uuid,
        source_blob_id: Uuid,
        format: OfficeFormat,
        target_space_id: Option<Uuid>,
        request_id: &str,
    ) -> Result<OfficeImportJobView, OfficeError> {
        self.enqueue(&NewImport {
            org_id,
            created_by,
            source_blob_id,
            format,
            target_space_id,
            title: String::new(),
            request_id: request_id.to_owned(),
        })
        .await
    }

    /// Creates a `queued` job and returns its view, suitable for HTTP `202 Accepted`.
    ///
    /// The source blob must exist in the org, be `ready`, and have been uploaded by
    /// `created_by`: a missing, foreign or other user's blob is `404 not_found` (existence
    /// is never leaked across owners). A not-ready blob, a blob that is a file already and a
    /// blob that has a job in this org are `409 conflict`. The source stays reserved against
    /// the storage quota while the job is active.
    pub async fn enqueue(&self, new: &NewImport) -> Result<OfficeImportJobView, OfficeError> {
        let mut tx = begin_request(self.pool()).await?;
        if !lock_org_key_share(&mut tx, new.org_id).await? {
            return Err(OfficeError::NotFound);
        }
        self.quota_guard()
            .lock_org_storage(&mut tx, new.org_id)
            .await?;
        let blob = sqlx::query(
            "SELECT uploaded_by, status, size FROM blobs \
             WHERE org_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(new.org_id)
        .bind(new.source_blob_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(blob) = blob else {
            return Err(OfficeError::NotFound);
        };
        let uploaded_by: Option<Uuid> = blob.try_get("uploaded_by")?;
        let status: String = blob.try_get("status")?;
        if uploaded_by != Some(new.created_by) {
            return Err(OfficeError::NotFound);
        }
        if status != "ready" || is_stored_file(&mut tx, new.org_id, new.source_blob_id).await? {
            return Err(OfficeError::Conflict);
        }
        // The same request twice at once: the second finds the first's job here and is not
        // counted against the queue.
        let queued_already: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM office_import_jobs \
             WHERE org_id = $1 AND source_blob_id = $2)",
        )
        .bind(new.org_id)
        .bind(new.source_blob_id)
        .fetch_one(&mut *tx)
        .await?;
        if queued_already {
            return Err(OfficeError::Conflict);
        }
        let queued: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM office_import_jobs WHERE created_by = $1 AND status = 'queued'",
        )
        .bind(new.created_by)
        .fetch_one(&mut *tx)
        .await?;
        if queued >= MAX_QUEUED_PER_PERSON {
            return Err(OfficeError::TooManyJobs {
                retry_after_secs: QUEUE_FULL_RETRY_SECS,
            });
        }
        self.keep_reserved(
            &mut tx,
            new.org_id,
            new.source_blob_id,
            blob.try_get("size")?,
        )
        .await?;
        let id = Uuid::now_v7();
        let inserted = sqlx::query(
            "INSERT INTO office_import_jobs \
             (id, org_id, created_by, source_blob_id, format, target_space_id, status, request_id, \
              active_source_blob_id, title) \
             VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $4, $8)",
        )
        .bind(id)
        .bind(new.org_id)
        .bind(new.created_by)
        .bind(new.source_blob_id)
        .bind(new.format.as_str())
        .bind(new.target_space_id)
        .bind(&new.request_id)
        .bind(&new.title)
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
        let job = lock_job(&mut tx, new.org_id, id)
            .await?
            .ok_or(OfficeError::Internal("enqueued job vanished".to_owned()))?;
        tx.commit().await?;
        Ok(job.view())
    }

    /// Renews the source's reservation, or takes it again when it was pruned.
    async fn keep_reserved(
        &self,
        tx: &mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
    ) -> Result<(), OfficeError> {
        let guard = self.quota_guard();
        if guard.has_reservation(&mut *tx, org_id, blob_id).await? {
            guard.extend(&mut *tx, org_id, blob_id).await?;
        } else {
            guard
                .reserve(&mut *tx, org_id, blob_id, size_bytes, SOURCE_RESERVATION)
                .await?;
        }
        Ok(())
    }

    /// Reads one job, strictly inside its organization. `None` maps to `404 not_found`, the
    /// same answer for an unknown id and another organization's id.
    pub async fn get_job(
        &self,
        org_id: Uuid,
        job_id: Uuid,
    ) -> Result<Option<OfficeImportJobView>, OfficeError> {
        Ok(self.find_job(org_id, job_id).await?.map(|job| job.view()))
    }

    /// [`Self::get_job`] with the whole row, so a route can check who started it.
    pub async fn find_job(
        &self,
        org_id: Uuid,
        job_id: Uuid,
    ) -> Result<Option<OfficeImportJob>, OfficeError> {
        self.find_by("id", org_id, job_id).await
    }

    /// The one job of a source blob, whatever its status, only when `person_id` started it, so
    /// another person's upload is answered as one without a job.
    pub async fn find_own_job_by_source(
        &self,
        org_id: Uuid,
        person_id: Uuid,
        source_blob_id: Uuid,
    ) -> Result<Option<OfficeImportJob>, OfficeError> {
        // The column list is a fixed constant; values stay bound parameters.
        let row = sqlx::query(AssertSqlSafe(format!(
            "SELECT {JOB_COLUMNS} FROM office_import_jobs \
             WHERE org_id = $1 AND source_blob_id = $2 AND created_by = $3"
        )))
        .bind(org_id)
        .bind(source_blob_id)
        .bind(person_id)
        .fetch_optional(self.pool())
        .await?;
        row.map(job_from_row).transpose()
    }

    async fn find_by(
        &self,
        column: &'static str,
        org_id: Uuid,
        value: Uuid,
    ) -> Result<Option<OfficeImportJob>, OfficeError> {
        // The column names are fixed constants; values stay bound parameters.
        let row = sqlx::query(AssertSqlSafe(format!(
            "SELECT {JOB_COLUMNS} FROM office_import_jobs WHERE org_id = $1 AND {column} = $2"
        )))
        .bind(org_id)
        .bind(value)
        .fetch_optional(self.pool())
        .await?;
        row.map(job_from_row).transpose()
    }

    /// The upload `blob_id` of the organization, whoever's it is.
    pub async fn source_blob(
        &self,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> Result<Option<SourceBlob>, OfficeError> {
        let row = sqlx::query(
            "SELECT uploaded_by, status = 'ready' AS ready, size, filename, storage_key \
             FROM blobs WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(blob_id)
        .fetch_optional(self.pool())
        .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(SourceBlob {
            uploaded_by: row.try_get("uploaded_by")?,
            ready: row.try_get("ready")?,
            size_bytes: row.try_get("size")?,
            filename: row.try_get("filename")?,
            storage_key: row.try_get("storage_key")?,
        }))
    }
}

/// Whether the upload is a Drive file or pinned by a document. An import deletes its source,
/// so it never takes one of those.
async fn is_stored_file(
    tx: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<bool, OfficeError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = $2) \
         OR EXISTS (SELECT 1 FROM crdt_snapshot_blob_pins WHERE org_id = $1 AND blob_id = $2) \
         OR EXISTS (SELECT 1 FROM workspace_asset_images WHERE org_id = $1 AND blob_id = $2)",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(&mut *tx)
    .await?)
}
