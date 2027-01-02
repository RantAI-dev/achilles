//! Registrations of pictures on a Doc or Slide (`workspace_asset_images`): the rows an
//! imported file's pictures get, and the rows a copy of its source carries over. A registration
//! is permission to fetch, not a use of the bytes: `blob.reclaim` removes it with a blob that
//! nothing else uses.

use achilles_blobs::is_raster_type;
use achilles_core::asset_kind::AssetKind;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::storage::lock_org_storage;

/// The pixel size of an image.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageSize {
    pub width: i32,
    pub height: i32,
}

impl WorkspaceService {
    /// Registers the pictures of an imported file on `asset`, which the caller's transaction has
    /// just made. Each blob is judged under the organization's storage row and its own row lock:
    /// uploaded by `caller`, ready, a raster type, and with its upload reservation still there,
    /// which counts it until a snapshot pins it.
    ///
    /// # Errors
    ///
    /// [`WorkspaceError::Conflict`] for a kind without images, and when any picture fails; the
    /// caller's transaction must then not keep anything of the asset.
    pub async fn register_imported_images(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset: &AssetRow,
        images: &[(Uuid, ImageSize)],
    ) -> Result<(), WorkspaceError> {
        if images.is_empty() {
            return Ok(());
        }
        live_document(asset)?;
        lock_org_storage(conn, caller.org_id).await?;
        let ids: Vec<Uuid> = images.iter().map(|&(id, _)| id).collect();
        // The storage row, the reservations, then every blob in one statement in id order, and
        // only then the registrations.
        let reserved: Vec<Uuid> = sqlx::query_scalar(
            "SELECT blob_id FROM workspace_upload_reservations \
             WHERE org_id = $1 AND blob_id = ANY($2) ORDER BY blob_id FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await?;
        let ready: Vec<(Uuid, i64, Option<String>)> = sqlx::query_as(
            "SELECT id, size, detected_type FROM blobs \
             WHERE org_id = $1 AND id = ANY($2) AND uploaded_by = $3 AND status = 'ready' \
             ORDER BY id FOR SHARE",
        )
        .bind(caller.org_id)
        .bind(&ids)
        .bind(caller.user_id)
        .fetch_all(&mut *conn)
        .await?;
        for &(blob_id, size) in images {
            let size_bytes = ready
                .iter()
                .find(|(id, _, found)| {
                    *id == blob_id
                        && reserved.contains(id)
                        && found.as_deref().is_some_and(is_raster_type)
                })
                .map(|&(_, size_bytes, _)| size_bytes)
                .ok_or(WorkspaceError::Conflict(
                    "A picture of this import cannot be used.",
                ))?;
            insert_registration(conn, caller, asset.id, blob_id, size, size_bytes).await?;
        }
        Ok(())
    }
}

/// Writes one registration and its audit row. `false` when the asset has the image already.
async fn insert_registration(
    conn: &mut PgConnection,
    caller: &WorkspaceCaller,
    asset_id: Uuid,
    blob_id: Uuid,
    size: ImageSize,
    size_bytes: i64,
) -> Result<bool, WorkspaceError> {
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
    .execute(&mut *conn)
    .await?;
    let created = inserted.rows_affected() == 1;
    if created {
        caller
            .audit(
                conn,
                "workspace.image_added",
                "asset",
                asset_id,
                json!({ "blobId": blob_id, "sizeBytes": size_bytes }),
            )
            .await?;
    }
    Ok(created)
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
