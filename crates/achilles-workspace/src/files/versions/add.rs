//! The upload of a new version of a Drive file: who may start one, and the write that makes the
//! uploaded blob the file's current version. The same POST again finds its version, and bytes
//! the file already holds are stored once.

use achilles_blobs::{BlobError, blob_still_referenced, lock_ready_blob, schedule_blob_reclaim};
use achilles_core::asset_kind::AssetKind;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::view::{FileVersion, load_version};
use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::view::{AssetView, load_view};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::files::from_blob_error;
use crate::storage::{apply_ref_delta, lock_org_storage, take_reservation};

/// A version the upload of `blob_id` made: the file as it is now, and whether this call wrote it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AddedVersion {
    pub asset: AssetView,
    pub version: FileVersion,
    pub created: bool,
}

impl WorkspaceService {
    /// Judges the upload start of a new version: editor on a live file. All reads share one
    /// snapshot, so a grant removed meanwhile is never mixed with the membership before it.
    pub async fn check_version_upload(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;
        let (live, active) = self.live_caller_on(&mut tx, caller).await?;
        if !self
            .check_asset_on(&mut tx, &live, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if !active
            || !self
                .check_asset_on(&mut tx, &live, asset_id, "editor")
                .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        live_file(&row)?;
        tx.commit().await?;
        Ok(())
    }

    /// Makes the caller's ready blob the next version of the file, in one transaction under the
    /// file's row. A blob that already made a version of this file for this caller answers with
    /// it, also when the blob is gone by now.
    pub async fn add_file_version(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        blob_id: Uuid,
    ) -> Result<AddedVersion, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (caller, row) = self
            .lock_viewed_asset_with(&mut tx, caller, asset_id, AssetRowLock::Update)
            .await?;
        if !self
            .check_asset_on(&mut tx, &caller, asset_id, "editor")
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        live_file(&row)?;

        let made = version_of_upload(&mut tx, &caller, asset_id, blob_id).await?;
        let created = made.is_none();
        let version_id = match made {
            Some(version_id) => version_id,
            None => {
                self.write_version(&mut tx, &caller, asset_id, blob_id)
                    .await?
            }
        };

        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let ctx = WorkspaceContext::new(&caller, self.perm.as_ref(), &self.hooks);
        let asset = load_view(&mut tx, &ctx, &row).await?;
        let version = load_version(&mut tx, caller.org_id, asset_id, version_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        tx.commit().await?;
        Ok(AddedVersion {
            asset,
            version,
            created,
        })
    }

    /// Writes the next version from the caller's upload and returns its id. The caller holds the
    /// asset row and the access rows.
    async fn write_version(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        blob_id: Uuid,
    ) -> Result<Uuid, WorkspaceError> {
        let org_id = caller.org_id;
        let storage = lock_org_storage(conn, org_id).await?;

        let upload: Option<(Option<Uuid>, String)> =
            sqlx::query_as("SELECT uploaded_by, status FROM blobs WHERE org_id = $1 AND id = $2")
                .bind(org_id)
                .bind(blob_id)
                .fetch_optional(&mut *conn)
                .await?;
        // Another person's blob reads like an unknown id.
        let status = match upload {
            Some((Some(uploader), status)) if uploader == caller.user_id => status,
            _ => return Err(WorkspaceError::NotFound),
        };
        // Before the search for the same bytes, which an unfinished upload would pass unseen.
        if status != "ready" {
            return Err(from_blob_error(BlobError::Conflict));
        }
        // Given back below if anything refuses: the transaction rolls back.
        let reserved = take_reservation(conn, org_id, blob_id).await?;
        // Blob rows are locked in id order, all before the refs row: `blob.reclaim` holds a blob
        // row while its delete reads that row.
        let older = same_bytes(conn, org_id, asset_id, blob_id).await?;
        if let Some(older) = older.filter(|id| *id < blob_id) {
            lock_ready_blob(conn, org_id, older)
                .await
                .map_err(from_blob_error)?;
        }
        let ready = lock_ready_blob(conn, org_id, blob_id)
            .await
            .map_err(from_blob_error)?;
        if let Some(older) = older.filter(|id| *id > blob_id) {
            lock_ready_blob(conn, org_id, older)
                .await
                .map_err(from_blob_error)?;
        }
        if blob_still_referenced(conn, org_id, blob_id).await? {
            return Err(WorkspaceError::Conflict("This upload is already in use."));
        }

        let stored = older.unwrap_or(blob_id);
        // Judged after the search: bytes the file holds already add nothing.
        if older.is_none() && reserved.is_none() {
            self.require_room(conn, org_id, &storage, ready.size_bytes)
                .await?;
        }
        apply_ref_delta(conn, org_id, stored, ready.size_bytes, 1, 0).await?;
        if older.is_some() {
            schedule_blob_reclaim(conn, org_id, blob_id).await?;
        }

        let version_id = Uuid::now_v7();
        let number: i32 = sqlx::query_scalar(
            "INSERT INTO workspace_file_versions \
             (id, org_id, asset_id, version_number, blob_id, is_pinned, created_by, \
              uploaded_blob_id, filename) \
             SELECT $1, $2, $3, coalesce(max(version_number), 0) + 1, $4, false, $5, $6, $7 \
             FROM workspace_file_versions WHERE org_id = $2 AND asset_id = $3 \
             RETURNING version_number",
        )
        .bind(version_id)
        .bind(org_id)
        .bind(asset_id)
        .bind(stored)
        .bind(caller.user_id)
        .bind(blob_id)
        .bind(&ready.filename)
        .fetch_one(&mut *conn)
        .await?;
        sqlx::query(
            "UPDATE workspace_assets SET current_file_version_id = $3, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(asset_id)
        .bind(version_id)
        .execute(&mut *conn)
        .await?;
        caller
            .audit(
                conn,
                "workspace.file_version_created",
                "asset",
                asset_id,
                json!({
                    "versionNumber": number,
                    "blobId": stored,
                    "sizeBytes": ready.size_bytes,
                }),
            )
            .await?;
        Ok(version_id)
    }
}

/// `409 conflict` for a kind that has no versions, then `409 asset_trashed`.
fn live_file(row: &AssetRow) -> Result<(), WorkspaceError> {
    if row.kind != AssetKind::File {
        return Err(WorkspaceError::Conflict("Only a Drive file has versions."));
    }
    if row.trashed_at.is_some() {
        return Err(WorkspaceError::AssetTrashed);
    }
    Ok(())
}

/// The version this caller's upload of `blob_id` made on the file.
async fn version_of_upload(
    conn: &mut PgConnection,
    caller: &WorkspaceCaller,
    asset_id: Uuid,
    blob_id: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT id FROM workspace_file_versions \
         WHERE org_id = $1 AND asset_id = $2 AND uploaded_blob_id = $3 AND created_by = $4 \
         ORDER BY version_number LIMIT 1",
    )
    .bind(caller.org_id)
    .bind(asset_id)
    .bind(blob_id)
    .bind(caller.user_id)
    .fetch_optional(conn)
    .await
}

/// The blob of a version of this file with the upload's bytes and declared type, which decides
/// how they are served. Never another file's, so it tells nobody what other files hold. Those
/// columns never change once a blob is ready, so no row is locked to compare them.
async fn same_bytes(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    upload_id: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT v.blob_id FROM workspace_file_versions v \
         JOIN blobs b ON b.org_id = v.org_id AND b.id = v.blob_id \
         JOIN blobs u ON u.org_id = $1 AND u.id = $3 \
         WHERE v.org_id = $1 AND v.asset_id = $2 \
           AND b.sha256 = u.sha256 AND b.size = u.size AND b.content_type = u.content_type \
         ORDER BY v.version_number LIMIT 1",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(upload_id)
    .fetch_optional(conn)
    .await
}
