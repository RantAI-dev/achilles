//! Duplicating an asset through the one registered duplicate hook for its kind.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetView;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Duplicates one live asset the caller can view: a new row owned by the caller in
    /// the source Space (when they can edit there) or their My Drive, content copied by
    /// the registered hook. No hook for the kind is `409 conflict`.
    pub async fn duplicate_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        title: Option<String>,
    ) -> Result<AssetView, WorkspaceError> {
        todo!()
    }
}
