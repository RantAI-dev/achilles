//! Renaming an asset the caller can edit.

use serde_json::json;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::view::load_view;
use crate::assets::{AssetView, valid_title};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Renames one live asset the caller is an editor of, auditing `asset_renamed`.
    pub async fn rename_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        title: String,
    ) -> Result<AssetView, WorkspaceError> {
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_asset(caller, asset_id, "editor").await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        let title = valid_title(&title)?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The row is locked without the live check, so the fresh judgments below
        // answer in precedence order: unseen after a revoke while waiting is 404,
        // never 409 for a trashed asset the caller can no longer view.
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::Update)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        // Judged again under the row lock, on this transaction: the caller's live
        // membership and role, then viewer, active standing, Trash and editor. A
        // downgrade, demotion or deactivation committed while this request waited
        // for the lock is what answers; a deactivated caller who keeps a viewer
        // grant is refused here, never answered 409 for the trashed row.
        let (live, active) = self.live_caller_on(&mut tx, caller).await?;
        let ctx = WorkspaceContext::new(&live, self.perm.as_ref(), &self.hooks);
        if !self
            .check_asset_on(&mut tx, &live, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if !active {
            return Err(WorkspaceError::PermissionDenied);
        }
        if row.trashed_at.is_some() {
            return Err(WorkspaceError::AssetTrashed);
        }
        if !self
            .check_asset_on(&mut tx, &live, asset_id, "editor")
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        let from = row.title.clone();
        sqlx::query(
            "UPDATE workspace_assets SET title = $1, updated_at = now() \
             WHERE org_id = $2 AND id = $3",
        )
        .bind(&title)
        .bind(caller.org_id)
        .bind(asset_id)
        .execute(&mut *tx)
        .await?;
        live.audit(
            &mut tx,
            "workspace.asset_renamed",
            "asset",
            asset_id,
            json!({ "from": from, "to": title }),
        )
        .await?;
        let updated = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let view = load_view(&mut tx, &ctx, &updated).await?;
        tx.commit().await?;
        Ok(view)
    }
}
