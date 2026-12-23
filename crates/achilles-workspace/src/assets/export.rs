//! The last step of an export, after the file is rendered and before it leaves.

use achilles_core::asset_kind::AssetKind;
use serde_json::json;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Judges the caller again under the access locks, writes the audit row `docs.exported` and
    /// returns the title of the locked row, which names the file. Access that went away while the
    /// file was rendered is refused here; after `Ok` the file may leave.
    pub async fn record_doc_export(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<String, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (caller, row) = self.lock_viewed_asset(&mut tx, caller, asset_id).await?;
        if row.kind != AssetKind::Doc || row.trashed_at.is_some() {
            return Err(WorkspaceError::NotFound);
        }
        caller
            .audit(&mut tx, "docs.exported", "asset", asset_id, json!({}))
            .await?;
        tx.commit().await?;
        Ok(row.title)
    }

    /// [`record_doc_export`](Self::record_doc_export) for an Office file of an asset of `kind`:
    /// the same second judgement, the audit row `workspace.export_created` naming `format`, and
    /// the locked title.
    pub async fn record_export(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        kind: AssetKind,
        format: &str,
    ) -> Result<String, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (caller, row) = self.lock_viewed_asset(&mut tx, caller, asset_id).await?;
        if row.kind != kind || row.trashed_at.is_some() {
            return Err(WorkspaceError::NotFound);
        }
        caller
            .audit(
                &mut tx,
                "workspace.export_created",
                "asset",
                asset_id,
                json!({ "format": format }),
            )
            .await?;
        tx.commit().await?;
        Ok(row.title)
    }
}
