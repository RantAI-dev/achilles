//! What a caller may do with one asset for realtime document sync: its kind, the caller's
//! highest role on it and the caller's display name. One answer serves the document ticket
//! route, the state route and the document socket, so the three cannot disagree.

use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::grants::AssetRole;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// The caller's access to one asset, for the document socket routes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentAccessInfo {
    pub kind: AssetKind,
    /// The caller's highest role on the asset, as the permission service sees it: an
    /// owner in a Space is not an editor unless the Space makes them one.
    pub role: AssetRole,
    /// The caller's own display name, shown to the other members in awareness.
    pub display_name: String,
}

impl WorkspaceService {
    /// The caller's kind, highest role and display name for `asset_id`, or `None` when the
    /// asset is missing, trashed, in another organization, or the caller may not view it.
    /// Every `None` case answers the same way outside this crate, so they stay undistinguished
    /// here too.
    pub async fn document_access(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<Option<DocumentAccessInfo>, WorkspaceError> {
        // Checks before the transaction, like the other asset reads: no owner shortcut,
        // because in a Space the owner holds commenter and viewer and editing comes
        // from the Space; in My Drive the owner holds editor tuples.
        let role = if self.check_asset(caller, asset_id, "editor").await? {
            Some(AssetRole::Editor)
        } else if self.check_asset(caller, asset_id, "commenter").await? {
            Some(AssetRole::Commenter)
        } else if self.check_asset(caller, asset_id, "viewer").await? {
            Some(AssetRole::Viewer)
        } else {
            None
        };
        let Some(role) = role else {
            return Ok(None);
        };
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None).await?;
        let Some(row) = row else {
            return Ok(None);
        };
        if row.trashed_at.is_some() {
            return Ok(None);
        }
        let display_name: String =
            sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
                .bind(caller.user_id)
                .fetch_one(&mut *tx)
                .await?;
        let info = DocumentAccessInfo {
            kind: row.kind,
            role,
            display_name,
        };
        tx.commit().await?;
        Ok(Some(info))
    }
}
