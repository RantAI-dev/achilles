//! Creating an asset row (never a content row) and its owner tuples, in the caller's
//! transaction.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use sqlx::PgConnection;

use crate::WorkspaceService;
use crate::assets::{AssetRow, CreateAssetInput, NewAsset};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

/// Inserts one asset for `ctx.caller`: locks the destination Space `FOR SHARE` when set,
/// requires editor there (404 when the caller cannot view it, 403 when view only), calls
/// the registered `AssetCreateGuard`, writes the row, the owner tuples and the audit row.
pub async fn create_asset(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    new: NewAsset,
) -> Result<AssetRow, WorkspaceError> {
    todo!()
}

impl WorkspaceService {
    /// Creates an empty asset of a CRDT or base kind for the caller, in their My Drive
    /// or in a Space they can edit.
    pub async fn create_asset(
        &self,
        caller: &WorkspaceCaller,
        input: CreateAssetInput,
    ) -> Result<crate::assets::AssetView, WorkspaceError> {
        todo!()
    }
}
