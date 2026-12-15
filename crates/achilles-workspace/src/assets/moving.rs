//! Moving an asset between My Drive and a Space: the one function that rewrites its
//! location and location-dependent tuples together.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::{AssetRow, AssetView};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

/// Rewrites `space_id` and `updated_at`, deletes the old `parent` tuple and writes the
/// new one, and writes or deletes the owner's `editor` tuple, all together. The caller
/// holds the asset row locked and has already judged both ends of the move.
pub async fn set_location(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    asset: &AssetRow,
    new_space_id: Option<Uuid>,
) -> Result<AssetRow, WorkspaceError> {
    todo!()
}

impl WorkspaceService {
    /// Moves one live asset to a Space the caller can edit, or back to the caller's own
    /// My Drive, auditing `asset_moved`.
    pub async fn move_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        space_id: Option<Uuid>,
    ) -> Result<AssetView, WorkspaceError> {
        todo!()
    }
}
