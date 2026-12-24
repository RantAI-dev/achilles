//! What an export asks of the workspace: the pictures that may leave with the file, and the last
//! step, after the file is rendered and before it leaves.

use achilles_core::asset_kind::AssetKind;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// A picture registered on the asset, ready to be read from object storage.
#[derive(Clone, Debug, PartialEq, Eq, sqlx::FromRow)]
pub struct ExportImage {
    pub blob_id: Uuid,
    pub size_bytes: i64,
    pub storage_key: String,
    pub width: i32,
    pub height: i32,
}

impl WorkspaceService {
    /// The pictures of `blob_ids` whose bytes may leave with an export of the asset: judged and
    /// read in one transaction under the access locks. Only a ready blob of the caller's
    /// organization that is registered on this asset is answered. A document can name any blob
    /// id, so whatever fails this is simply absent: handing it out would give the caller another
    /// person's file.
    pub async fn export_images(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        kind: AssetKind,
        blob_ids: &[Uuid],
    ) -> Result<Vec<ExportImage>, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let (caller, _) = self
            .lock_exportable(&mut tx, caller, asset_id, kind)
            .await?;
        let images = sqlx::query_as::<_, ExportImage>(
            "SELECT i.blob_id, b.size AS size_bytes, b.storage_key, i.width, i.height \
             FROM workspace_asset_images i \
             JOIN blobs b ON b.org_id = i.org_id AND b.id = i.blob_id \
             WHERE i.org_id = $1 AND i.asset_id = $2 AND i.blob_id = ANY($3) \
             AND b.status = 'ready' AND b.storage_key IS NOT NULL ORDER BY i.blob_id",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(blob_ids)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(images)
    }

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
        let (caller, row) = self
            .lock_exportable(&mut tx, caller, asset_id, kind)
            .await?;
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

    /// The judgement of [`record_export`](Self::record_export) again, with no audit row: storing
    /// a large file takes long enough for access to end.
    pub async fn judge_export(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        kind: AssetKind,
    ) -> Result<(), WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        self.lock_exportable(&mut tx, caller, asset_id, kind)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// [`lock_viewed_asset`](Self::lock_viewed_asset) for a live asset of `kind`; another kind
    /// and the Trash are `NotFound`.
    async fn lock_exportable(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        kind: AssetKind,
    ) -> Result<(WorkspaceCaller, AssetRow), WorkspaceError> {
        let (caller, row) = self.lock_viewed_asset(conn, caller, asset_id).await?;
        if row.kind != kind || row.trashed_at.is_some() {
            return Err(WorkspaceError::NotFound);
        }
        Ok((caller, row))
    }
}
