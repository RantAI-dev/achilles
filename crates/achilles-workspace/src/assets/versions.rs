//! What the document version calls need from the workspace: the caller's right to change an asset,
//! judged on the write transaction, and the audit row in it.

use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Judges on `conn` that `caller` may change the versions of `asset_id`. The caller's
    /// transaction already holds the asset row `FOR SHARE`, so this takes no row lock.
    ///
    /// Unseen or trashed is `NotFound`; an inactive membership or a role below editor is
    /// `PermissionDenied`.
    pub async fn check_version_write_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        let (live, active) = self.live_caller_on(conn, caller).await?;
        if !self.check_asset_on(conn, &live, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !active {
            return Err(WorkspaceError::PermissionDenied);
        }
        let row = fetch_asset_row(&mut *conn, caller.org_id, asset_id, AssetRowLock::None).await?;
        if row.is_none_or(|row| row.trashed_at.is_some()) {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_asset_on(conn, &live, asset_id, "editor").await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        Ok(())
    }

    /// Audits `asset_version_named` in the caller's write transaction.
    pub async fn record_version_named_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        version_id: Uuid,
        name: &str,
    ) -> Result<(), WorkspaceError> {
        let (live, _) = self.live_caller_on(conn, caller).await?;
        live.audit(
            conn,
            "workspace.asset_version_named",
            "asset",
            asset_id,
            json!({ "versionId": version_id, "name": name }),
        )
        .await
    }
    /// Audits `asset_version_restored` in the caller's write transaction. `generation` is the
    /// document's new one, and `previous_version_id` the version that kept the replaced state.
    pub async fn record_version_restored_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        version_id: Uuid,
        previous_version_id: Option<Uuid>,
        generation: i64,
    ) -> Result<(), WorkspaceError> {
        let (live, _) = self.live_caller_on(conn, caller).await?;
        live.audit(
            conn,
            "workspace.asset_version_restored",
            "asset",
            asset_id,
            json!({
                "versionId": version_id,
                "previousVersionId": previous_version_id,
                "generation": generation,
            }),
        )
        .await
    }
}
