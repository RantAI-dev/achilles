//! "Keep forever" on one version. A pin changes no byte count, so it stops after the access rows
//! and takes no storage row.

use serde_json::json;
use uuid::Uuid;

use super::list::{PIN_LIMIT, pinned_count};
use super::view::{FileVersion, load_version};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// The version as the request left it, and how many versions of the file are pinned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PinnedVersion {
    pub version: FileVersion,
    pub pinned_count: i64,
}

impl WorkspaceService {
    /// Pins or unpins one version. The same value again changes nothing and writes no audit row.
    pub async fn set_file_version_pin(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        version_id: Uuid,
        is_pinned: bool,
    ) -> Result<PinnedVersion, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let caller = self.lock_editable_file(&mut tx, caller, asset_id).await?;
        // Read under the asset row: a version deleted while this waited for it is gone, and no
        // other pin of the file is counted or written meanwhile.
        let was_pinned: bool = sqlx::query_scalar(
            "SELECT is_pinned FROM workspace_file_versions \
             WHERE org_id = $1 AND asset_id = $2 AND id = $3",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(version_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(WorkspaceError::NotFound)?;
        if was_pinned != is_pinned {
            if is_pinned && pinned_count(&mut tx, caller.org_id, asset_id).await? >= PIN_LIMIT {
                return Err(WorkspaceError::Conflict(
                    "This file has as many versions kept forever as it may have.",
                ));
            }
            // `unpinned_at` starts the day in which a wrong click can be undone, so it is read from
            // the clock: `now()` is older than the wait for the file's row.
            let (number, blob_id, size_bytes): (i32, Uuid, i64) = sqlx::query_as(
                "UPDATE workspace_file_versions v SET is_pinned = $4, \
                     unpinned_at = CASE WHEN $4 THEN NULL ELSE clock_timestamp() END, updated_at = now() \
                 FROM blobs b \
                 WHERE v.org_id = $1 AND v.asset_id = $2 AND v.id = $3 \
                   AND b.org_id = v.org_id AND b.id = v.blob_id \
                 RETURNING v.version_number, v.blob_id, b.size",
            )
            .bind(caller.org_id)
            .bind(asset_id)
            .bind(version_id)
            .bind(is_pinned)
            .fetch_one(&mut *tx)
            .await?;
            let action = if is_pinned {
                "workspace.file_version_pinned"
            } else {
                "workspace.file_version_unpinned"
            };
            caller
                .audit(
                    &mut tx,
                    action,
                    "asset",
                    asset_id,
                    json!({
                        "versionNumber": number,
                        "blobId": blob_id,
                        "sizeBytes": size_bytes,
                    }),
                )
                .await?;
        }
        let version = load_version(&mut tx, caller.org_id, asset_id, version_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let pinned_count = pinned_count(&mut tx, caller.org_id, asset_id).await?;
        tx.commit().await?;
        Ok(PinnedVersion {
            version,
            pinned_count,
        })
    }
}
