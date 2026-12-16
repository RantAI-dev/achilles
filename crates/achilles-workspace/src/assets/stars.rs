//! Starring and unstarring assets: a personal preference, with no audit row.

use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::row::lock_live_asset;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Stars one live asset the caller can view.
    pub async fn star_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        sqlx::query(
            "INSERT INTO workspace_asset_stars (id, org_id, user_id, asset_id) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT ON CONSTRAINT uq_workspace_asset_stars_org_id_user_id_asset_id \
             DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(asset_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Removes the caller's star on one asset, trashed or not.
    pub async fn unstar_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let deleted = sqlx::query(
            "DELETE FROM workspace_asset_stars \
             WHERE org_id = $1 AND user_id = $2 AND asset_id = $3",
        )
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(asset_id)
        .execute(&mut *tx)
        .await?;
        if deleted.rows_affected() == 0 {
            return Err(WorkspaceError::NotFound);
        }
        tx.commit().await?;
        Ok(())
    }
}
