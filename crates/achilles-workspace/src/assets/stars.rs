//! Starring and unstarring assets: a personal preference, with no audit row.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use uuid::Uuid;

use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Stars one live asset the caller can view.
    pub async fn star_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        todo!()
    }

    /// Removes the caller's star on one asset, trashed or not.
    pub async fn unstar_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        todo!()
    }
}
