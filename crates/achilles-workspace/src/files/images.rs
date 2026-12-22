//! Images in a Doc or Slide (`workspace_asset_images`). A document names an image as
//! `/v1/blobs/<id>`; only a blob registered on the asset gets a download URL, so naming another
//! person's blob in a document hands out nothing. A registration is permission to fetch, not a
//! use of the bytes: `blob.reclaim` removes it with a blob that nothing else uses.
//!
//! Registering is two calls, because the object is read with no transaction open:
//! [`WorkspaceService::prepare_image`], then [`WorkspaceService::register_image`], which judges
//! everything again under its locks.

use achilles_blobs::{is_raster_type, lock_ready_blob};
use achilles_core::asset_kind::AssetKind;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::download::ResolvedDownload;
use super::from_blob_error;
use super::upload_target::UploadTargetRef;
use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::share_links::gate::lock_access_inputs;
use crate::storage::{lock_org_storage, reserve_uncounted};

/// The pixel size of an image.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageSize {
    pub width: i32,
    pub height: i32,
}

/// One registration as the API answers it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegisteredImage {
    pub size: ImageSize,
    pub content_type: String,
    pub size_bytes: i64,
    /// Whether this call wrote the registration.
    pub created: bool,
}

/// What a caller may register: a blob's bytes and, for a paste, the size its source stored.
struct Candidate {
    size_bytes: i64,
    pasted: Option<ImageSize>,
}

/// The one refusal of bytes that are not a picture a document can show.
#[must_use]
pub fn not_an_image() -> WorkspaceError {
    WorkspaceError::field(
        "/blobId",
        "invalid",
        "Use a JPEG, PNG, WebP or GIF image of at most 16384 by 16384 pixels.",
    )
}

impl WorkspaceService {
    /// Judges a registration before anything is locked. `None` means the server must read the
    /// object to find its size; a blob already on the asset, or pasted, has a stored one.
    pub async fn prepare_image(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        blob_id: Uuid,
        source_asset_id: Option<Uuid>,
        max_size_bytes: u64,
    ) -> Result<Option<ImageSize>, WorkspaceError> {
        self.check_upload_target(caller, &UploadTargetRef::Asset(asset_id))
            .await?;
        let mut conn = self.pool.acquire().await?;
        if let Some((size, _)) = registration(&mut conn, caller.org_id, asset_id, blob_id).await? {
            return Ok(Some(size));
        }
        let candidate = self
            .judge_blob(&mut conn, caller, blob_id, source_asset_id, max_size_bytes)
            .await?;
        Ok(candidate.pasted)
    }

    /// Registers the image on the asset and counts its bytes, in one transaction. `size` is what
    /// [`Self::prepare_image`] stored or the object's header says.
    pub async fn register_image(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        blob_id: Uuid,
        source_asset_id: Option<Uuid>,
        size: ImageSize,
        max_size_bytes: u64,
    ) -> Result<RegisteredImage, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let caller = self.lock_image_target(&mut tx, caller, asset_id).await?;
        let size_bytes = match registration(&mut tx, caller.org_id, asset_id, blob_id).await? {
            // Already on the asset: any editor may register it again, whoever owns the blob.
            Some((_, size_bytes)) => size_bytes,
            None => {
                self.judge_blob(&mut tx, &caller, blob_id, source_asset_id, max_size_bytes)
                    .await?
                    .size_bytes
            }
        };

        // Counted even when the image is already registered: a client registers before it
        // inserts, and the reservation must outlive that step.
        let storage = lock_org_storage(&mut tx, caller.org_id).await?;
        reserve_uncounted(
            &mut tx,
            caller.org_id,
            &storage,
            blob_id,
            size_bytes,
            self.hooks.storage_quota_bytes().unwrap_or(u64::MAX),
            self.hooks.quota_contributors(),
        )
        .await?;
        let ready = lock_ready_blob(&mut tx, caller.org_id, blob_id)
            .await
            .map_err(from_blob_error)?;
        let content_type = ready
            .detected_type
            .filter(|found| is_raster_type(found))
            .ok_or_else(not_an_image)?;

        let inserted = sqlx::query(
            "INSERT INTO workspace_asset_images \
             (org_id, asset_id, blob_id, width, height, added_by) \
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, asset_id, blob_id) DO NOTHING",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(blob_id)
        .bind(size.width)
        .bind(size.height)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
        let created = inserted.rows_affected() == 1;
        if created {
            caller
                .audit(
                    &mut tx,
                    "workspace.image_added",
                    "asset",
                    asset_id,
                    json!({ "blobId": blob_id, "sizeBytes": ready.size_bytes }),
                )
                .await?;
        }
        tx.commit().await?;
        Ok(RegisteredImage {
            size,
            content_type,
            size_bytes: ready.size_bytes,
            created,
        })
    }

    /// The blob a viewer of `asset_id` may download as one of its images. All reads share one
    /// snapshot, so a registration committed after access was revoked is never seen through the
    /// access the caller had before. Every id not registered here is the same 404.
    pub async fn resolve_image_download(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        blob_id: Uuid,
    ) -> Result<ResolvedDownload, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;
        if !self
            .check_asset_on(&mut tx, caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        live_document(&row)?;
        if registration(&mut tx, caller.org_id, asset_id, blob_id)
            .await?
            .is_none()
        {
            return Err(WorkspaceError::NotFound);
        }
        tx.commit().await?;
        Ok(ResolvedDownload {
            blob_id,
            share_link_id: None,
            asset_id,
        })
    }

    /// Takes the organization, asset and access locks of a registration and judges the caller
    /// under them, in the order [`Self::check_upload_target`] answers. Returns the caller with
    /// the role read under the lock.
    async fn lock_image_target(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<WorkspaceCaller, WorkspaceError> {
        lock_organization_shared(conn, caller.org_id).await?;
        let row = fetch_asset_row(&mut *conn, caller.org_id, asset_id, AssetRowLock::Share)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let role = match lock_access_inputs(conn, caller.org_id, caller.user_id, &row).await {
            Ok(role) => role,
            Err(WorkspaceError::PermissionDenied) => {
                // No view access outranks inactive membership.
                if !self
                    .check_asset_on(conn, caller, asset_id, "viewer")
                    .await?
                {
                    return Err(WorkspaceError::NotFound);
                }
                return Err(WorkspaceError::PermissionDenied);
            }
            Err(err) => return Err(err),
        };
        let caller = WorkspaceCaller {
            role,
            ..caller.clone()
        };
        if !self
            .check_asset_on(conn, &caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if !self
            .check_asset_on(conn, &caller, asset_id, "editor")
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        live_document(&row)?;
        Ok(caller)
    }

    /// Whether the caller may put this blob on a document: they uploaded it, or they paste it
    /// from a document that has it. Anything else is the same 404, another organization's blob
    /// and an unknown id included.
    async fn judge_blob(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        blob_id: Uuid,
        source_asset_id: Option<Uuid>,
        max_size_bytes: u64,
    ) -> Result<Candidate, WorkspaceError> {
        let pasted = match source_asset_id {
            Some(source) => self.pasted_size(conn, caller, source, blob_id).await?,
            None => None,
        };
        let row: Option<(Option<Uuid>, String, i64, Option<String>)> = sqlx::query_as(
            "SELECT uploaded_by, status, size, detected_type FROM blobs \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(blob_id)
        .fetch_optional(&mut *conn)
        .await?;
        let Some((uploaded_by, status, size_bytes, detected_type)) = row else {
            return Err(WorkspaceError::NotFound);
        };
        if pasted.is_none() && uploaded_by != Some(caller.user_id) {
            return Err(WorkspaceError::NotFound);
        }
        if status != "ready" {
            return Err(WorkspaceError::Conflict(
                "This upload is not ready to use yet.",
            ));
        }
        if !u64::try_from(size_bytes).is_ok_and(|size| size <= max_size_bytes) {
            return Err(WorkspaceError::BlobTooLarge);
        }
        if !detected_type.as_deref().is_some_and(is_raster_type) {
            return Err(not_an_image());
        }
        Ok(Candidate { size_bytes, pasted })
    }

    /// The stored size of the blob on `source`, when that is a live Doc or Slide the caller can
    /// view. The source is not locked, so the registration is read first and the view second: a
    /// view lost before the image was registered there does not count.
    async fn pasted_size(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        source: Uuid,
        blob_id: Uuid,
    ) -> Result<Option<ImageSize>, WorkspaceError> {
        let Some((size, _)) = registration(conn, caller.org_id, source, blob_id).await? else {
            return Ok(None);
        };
        if !self.check_asset_on(conn, caller, source, "viewer").await? {
            return Ok(None);
        }
        let row = fetch_asset_row(&mut *conn, caller.org_id, source, AssetRowLock::None).await?;
        Ok(row
            .is_some_and(|row| live_document(&row).is_ok())
            .then_some(size))
    }
}

/// `409 conflict` for a kind that has no images, then `409 asset_trashed`.
fn live_document(row: &AssetRow) -> Result<(), WorkspaceError> {
    if row.kind != AssetKind::Doc && row.kind != AssetKind::Slide {
        return Err(WorkspaceError::Conflict(
            "Only a Doc or Slide has embedded images.",
        ));
    }
    if row.trashed_at.is_some() {
        return Err(WorkspaceError::AssetTrashed);
    }
    Ok(())
}

/// The stored pixel size and byte size of one registration.
async fn registration(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    blob_id: Uuid,
) -> Result<Option<(ImageSize, i64)>, sqlx::Error> {
    let row: Option<(i32, i32, i64)> = sqlx::query_as(
        "SELECT i.width, i.height, b.size FROM workspace_asset_images i \
         JOIN blobs b ON b.org_id = i.org_id AND b.id = i.blob_id \
         WHERE i.org_id = $1 AND i.asset_id = $2 AND i.blob_id = $3",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(blob_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|(width, height, size_bytes)| (ImageSize { width, height }, size_bytes)))
}

/// Gives a copy of a Doc or Slide the images of its source, in the copy's transaction. A blob
/// that `blob.reclaim` has just deleted is left out instead of failing the copy: the key share
/// lock, taken in id order, waits for that job and then skips the row.
pub(crate) async fn copy_registrations(
    conn: &mut PgConnection,
    org_id: Uuid,
    source_asset_id: Uuid,
    new_asset_id: Uuid,
    added_by: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH kept AS ( \
             SELECT b.id, i.width, i.height FROM workspace_asset_images i \
             JOIN blobs b ON b.org_id = i.org_id AND b.id = i.blob_id \
             WHERE i.org_id = $1 AND i.asset_id = $2 \
             ORDER BY b.id FOR KEY SHARE OF b) \
         INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height, added_by) \
         SELECT $1, $3, id, width, height, $4 FROM kept",
    )
    .bind(org_id)
    .bind(source_asset_id)
    .bind(new_asset_id)
    .bind(added_by)
    .execute(&mut *conn)
    .await?;
    Ok(())
}
