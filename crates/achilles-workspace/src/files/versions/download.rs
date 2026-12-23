//! Which blob the download of one version hands out. The URL is minted as for the file's own
//! download.

use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::files::download::{DownloadVariant, ResolvedDownload};

impl WorkspaceService {
    /// Resolves the blob an editor may download from `version_id` of the file.
    pub async fn resolve_version_download(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        version_id: Uuid,
        variant: DownloadVariant,
    ) -> Result<ResolvedDownload, WorkspaceError> {
        let mut tx = self.editor_snapshot(caller, asset_id).await?;
        let (blob_id, thumbnail_blob_id, filename): (Uuid, Option<Uuid>, Option<String>) =
            sqlx::query_as(
                "SELECT blob_id, thumbnail_blob_id, filename FROM workspace_file_versions \
                 WHERE org_id = $1 AND asset_id = $2 AND id = $3",
            )
            .bind(caller.org_id)
            .bind(asset_id)
            .bind(version_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        tx.commit().await?;
        let (blob_id, filename) = variant
            .pick(Some(blob_id), thumbnail_blob_id, filename)
            .ok_or(WorkspaceError::NotFound)?;
        Ok(ResolvedDownload {
            blob_id,
            filename,
            share_link_id: None,
            asset_id,
        })
    }
}
