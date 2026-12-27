//! The restore of an older version: its content becomes a new current version. No byte is
//! new, so no restore is refused for room.

use achilles_blobs::lock_ready_blob;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::append::{NewVersion, append_version};
use super::view::FileVersion;
use crate::WorkspaceService;
use crate::assets::view::AssetView;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::files::from_blob_error;
use crate::storage::{RefDelta, apply_ref_deltas, lock_org_storage};

/// The file as it is now, and the version the restore made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestoredVersion {
    pub asset: AssetView,
    pub version: FileVersion,
}

#[derive(sqlx::FromRow)]
struct Source {
    version_number: i32,
    blob_id: Uuid,
    thumbnail_blob_id: Option<Uuid>,
    filename: Option<String>,
    current_version_id: Option<Uuid>,
}

impl WorkspaceService {
    /// Makes `version_id`'s content the current version, when the file is still at
    /// `expected_current`, so the same request sent twice restores once.
    pub async fn restore_file_version(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        version_id: Uuid,
        expected_current: Uuid,
    ) -> Result<RestoredVersion, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let caller = self.lock_editable_file(&mut tx, caller, asset_id).await?;
        lock_org_storage(&mut tx, caller.org_id).await?;

        // Read under the asset row: a version deleted while this waited for it is gone.
        let source: Source = sqlx::query_as(
            "SELECT v.version_number, v.blob_id, v.thumbnail_blob_id, v.filename, \
                    a.current_file_version_id AS current_version_id \
             FROM workspace_file_versions v \
             JOIN workspace_assets a ON a.org_id = v.org_id AND a.id = v.asset_id \
             WHERE v.org_id = $1 AND v.asset_id = $2 AND v.id = $3",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(version_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(WorkspaceError::NotFound)?;
        if source.current_version_id == Some(version_id) {
            return Err(WorkspaceError::Conflict(
                "This version is already the current one.",
            ));
        }
        if source.current_version_id != Some(expected_current) {
            return Err(WorkspaceError::Conflict(
                "The file has changed. Reload its versions and try again.",
            ));
        }

        let size_bytes = hold_again(&mut tx, caller.org_id, &source).await?;
        let (restored_id, number) = append_version(
            &mut tx,
            &caller,
            asset_id,
            NewVersion {
                blob_id: source.blob_id,
                thumbnail_blob_id: source.thumbnail_blob_id,
                uploaded_blob_id: None,
                filename: source.filename.as_deref(),
                restored_from_version: Some(source.version_number),
            },
        )
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.file_version_restored",
                "asset",
                asset_id,
                json!({
                    "versionNumber": number,
                    "blobId": source.blob_id,
                    "sizeBytes": size_bytes,
                    "restoredFromVersion": source.version_number,
                }),
            )
            .await?;
        let (asset, version) = self
            .file_and_version(&mut tx, &caller, asset_id, restored_id)
            .await?;
        tx.commit().await?;
        Ok(RestoredVersion { asset, version })
    }
}

/// Counts one more reference to the version's blob and thumbnail and returns the size of the
/// blob. The blobs are locked in id order, so no reclaim takes one meanwhile.
async fn hold_again(
    conn: &mut PgConnection,
    org_id: Uuid,
    source: &Source,
) -> Result<i64, WorkspaceError> {
    let mut blob_ids: Vec<Uuid> = [Some(source.blob_id), source.thumbnail_blob_id]
        .into_iter()
        .flatten()
        .collect();
    blob_ids.sort_unstable();
    let mut deltas = Vec::with_capacity(blob_ids.len());
    let mut size_bytes = 0;
    for blob_id in blob_ids {
        let ready = lock_ready_blob(conn, org_id, blob_id)
            .await
            .map_err(from_blob_error)?;
        if blob_id == source.blob_id {
            size_bytes = ready.size_bytes;
        }
        deltas.push(RefDelta {
            blob_id,
            size_bytes: ready.size_bytes,
            live: 1,
            trashed: 0,
        });
    }
    apply_ref_deltas(conn, org_id, &deltas).await?;
    Ok(size_bytes)
}
