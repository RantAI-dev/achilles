//! The pictures of an imported file: judged and stored before the settlement, and given back when
//! no asset takes them.
//!
//! A stored picture is a ready blob of the person who started the import, counted by its upload
//! reservation until the first snapshot pins it. Giving one back ends the reservation and
//! schedules `blob.reclaim`, which keeps any blob that something uses. A server that dies gives
//! nothing back: the reservation ends within the hour and the storage reconciliation takes it.
//!
//! Many pictures can take longer than one lease, so each of them first extends the job's claim.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::OrgRole;
use achilles_blobs::{
    Blob, BlobError, BlobQuotaGuard, Caller, raster_image_of, schedule_blob_reclaims,
};
use achilles_core::request_id::RequestId;
use achilles_office::{ImportPicture, OfficeError, OfficeImportJob, OfficeImporter, OfficePermit};
use achilles_workspace::files::images::ImageSize;
use bytes::Bytes;
use sqlx::PgPool;
use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::OfficeImports;
use super::handler::STORAGE_RETRY_SECS;

const MAX_PICTURES: usize = 200;
const MAX_PICTURE_BYTES: usize = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 100 * 1024 * 1024;
/// The longest one run may spend on the pictures. A picture's reservation lasts an hour from its
/// store, so all of them, and the settlement after them, must be done well within that: past it
/// the first pictures are no longer counted or kept.
pub(super) const PICTURE_PHASE: Duration = Duration::from_secs(600);

/// The pictures one run stored, or began to store. Dropping it gives them back.
pub(super) struct Pictures {
    pool: PgPool,
    quota_guard: Arc<dyn BlobQuotaGuard>,
    org_id: Uuid,
    /// Only ids that no blob had when this run took them.
    taken: Vec<Uuid>,
    /// The write in flight. It runs to its end also when the run is dropped.
    writing: Option<JoinHandle<Result<Blob, BlobError>>>,
    stored: Vec<(Uuid, ImageSize)>,
}

impl Pictures {
    /// Each stored picture with its pixel sides, in the importer's order.
    pub(super) fn images(&self) -> &[(Uuid, ImageSize)] {
        &self.stored
    }

    /// The asset has them: nothing is given back.
    pub(super) fn keep(mut self) {
        self.taken.clear();
    }
}

impl Drop for Pictures {
    fn drop(&mut self) {
        if self.taken.is_empty() {
            return;
        }
        // Without a runtime the reservations run out, as for a server that died.
        let Ok(runtime) = Handle::try_current() else {
            return;
        };
        let pool = self.pool.clone();
        let quota_guard = Arc::clone(&self.quota_guard);
        let org_id = self.org_id;
        let taken = std::mem::take(&mut self.taken);
        let writing = self.writing.take();
        // A task of its own: the drop may happen inside the transaction that failed.
        runtime.spawn(async move {
            // A write may still commit its row, so the give back comes after it.
            if let Some(writing) = writing {
                let _ = writing.await;
            }
            if let Err(error) = give_back(&pool, quota_guard.as_ref(), org_id, &taken).await {
                tracing::warn!(%org_id, %error, "giving back the pictures of an import failed");
            }
        });
    }
}

async fn give_back(
    pool: &PgPool,
    quota_guard: &dyn BlobQuotaGuard,
    org_id: Uuid,
    blob_ids: &[Uuid],
) -> Result<(), OfficeError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    quota_guard.lock_org_storage(&mut tx, org_id).await?;
    for &blob_id in blob_ids {
        quota_guard.release(&mut tx, org_id, blob_id).await?;
    }
    schedule_blob_reclaims(&mut tx, org_id, blob_ids).await?;
    tx.commit().await?;
    Ok(())
}

impl OfficeImports {
    /// Stores the pictures `named` by the importer, one at a time, each judged before it is
    /// written. An error gives back what was stored.
    pub(super) async fn store_pictures(
        &self,
        job: &OfficeImportJob,
        importer: &Arc<dyn OfficeImporter>,
        source: &Arc<Vec<u8>>,
        hold: &Arc<OfficePermit>,
        named: Vec<ImportPicture>,
    ) -> Result<Pictures, OfficeError> {
        let mut pictures = Pictures {
            pool: self.pool.clone(),
            quota_guard: Arc::clone(&self.quota_guard),
            org_id: job.org_id,
            taken: Vec::new(),
            writing: None,
            stored: Vec::new(),
        };
        if named.is_empty() {
            return Ok(pictures);
        }
        if named.len() > MAX_PICTURES {
            return Err(OfficeError::PayloadTooLarge);
        }
        let ids: HashSet<Uuid> = named.iter().map(|picture| picture.blob_id).collect();
        if ids.len() != named.len() {
            return Err(internal("an importer named one picture id twice"));
        }
        let started = Instant::now();
        let person = self.uploader(job).await?;
        let mut total = 0;
        for picture in named {
            if started.elapsed() >= self.picture_phase {
                tracing::warn!(job_id = %job.id, "storing the pictures of an import took too long");
                return Err(OfficeError::Overloaded {
                    retry_after_secs: STORAGE_RETRY_SECS,
                });
            }
            self.keep_claim(job).await?;
            let bytes = {
                let importer = Arc::clone(importer);
                let source = Arc::clone(source);
                let slot = Arc::clone(hold);
                tokio::task::spawn_blocking(move || {
                    let _slot = slot;
                    importer.picture(&source, &picture.part, MAX_PICTURE_BYTES)
                })
                .await
                .map_err(internal)??
            };
            total += bytes.len();
            if bytes.len() > MAX_PICTURE_BYTES || total > MAX_TOTAL_BYTES {
                return Err(OfficeError::PayloadTooLarge);
            }
            // What the bytes say, never what the child said.
            let raster = raster_image_of(&bytes).ok_or(OfficeError::Invalid)?;
            let size = ImageSize {
                width: i32::try_from(raster.width).map_err(internal)?,
                height: i32::try_from(raster.height).map_err(internal)?,
            };
            let blob_id = picture.blob_id;
            // The store answers an id that a blob has with that blob, which is not this run's
            // to register or to give back.
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM blobs WHERE id = $1)")
                    .bind(blob_id)
                    .fetch_one(&self.pool)
                    .await?;
            if exists {
                return Err(internal("an importer named the id of an existing blob"));
            }
            pictures.taken.push(blob_id);
            let extension = raster.content_type.trim_start_matches("image/");
            let filename = format!("picture.{extension}");
            let blobs = Arc::clone(&self.blobs);
            let person = person.clone();
            let slot = Arc::clone(hold);
            let writing = tokio::spawn(async move {
                let _slot = slot;
                let bytes = Bytes::from(bytes);
                blobs
                    .create_ready_with_quota(
                        &person,
                        blob_id,
                        &filename,
                        raster.content_type,
                        bytes,
                    )
                    .await
            });
            let written = pictures.writing.insert(writing).await;
            pictures.writing = None;
            written
                .map_err(internal)?
                .map_err(|error| store_error(job, error))?;
            pictures.stored.push((blob_id, size));
        }
        Ok(pictures)
    }

    /// An error once the job is no longer this run's: nothing more is stored for it, and the
    /// settlement answers the job as it is then.
    async fn keep_claim(&self, job: &OfficeImportJob) -> Result<(), OfficeError> {
        let claim_id = job
            .claim_id
            .ok_or_else(|| internal("claimed job has no claim id"))?;
        if !self
            .service
            .extend_claim(job.org_id, job.id, claim_id)
            .await?
        {
            return Err(internal("the claim on the import ended"));
        }
        Ok(())
    }

    /// The person who started the import, as the blob store records who uploaded.
    async fn uploader(&self, job: &OfficeImportJob) -> Result<Caller, OfficeError> {
        let membership = achilles_contacts::find_membership(&self.pool, job.org_id, job.created_by)
            .await
            .map_err(internal)?
            .ok_or(OfficeError::PermissionDenied)?;
        Ok(Caller {
            org_id: job.org_id,
            user_id: job.created_by,
            is_guest: membership.role == OrgRole::Guest,
            request_id: Some(RequestId::from_header(Some(&job.request_id))),
        })
    }
}

/// The job's error for a picture that was not stored.
fn store_error(job: &OfficeImportJob, error: BlobError) -> OfficeError {
    match error {
        BlobError::StorageLimitReached => OfficeError::StorageLimitReached,
        BlobError::TooLarge => OfficeError::PayloadTooLarge,
        // Says nothing about the file, so the job is tried again.
        BlobError::Upstream(_) | BlobError::Timeout => {
            tracing::warn!(job_id = %job.id, %error, "storing an import picture failed");
            OfficeError::Overloaded {
                retry_after_secs: STORAGE_RETRY_SECS,
            }
        }
        other => internal(other),
    }
}

fn internal(cause: impl ToString) -> OfficeError {
    OfficeError::Internal(cause.to_string())
}
