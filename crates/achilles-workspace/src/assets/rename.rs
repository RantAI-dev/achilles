//! Renaming an asset the caller can edit.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetView;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Renames one live asset the caller is an editor of, auditing `asset_renamed`.
    pub async fn rename_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        title: String,
    ) -> Result<AssetView, WorkspaceError> {
        todo!()
    }
}
