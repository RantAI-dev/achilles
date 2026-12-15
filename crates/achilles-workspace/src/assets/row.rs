//! Locking one live asset row: the single trash gate every mutation passes.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use sqlx::PgConnection;
use uuid::Uuid;

use crate::assets::AssetRow;
use crate::error::WorkspaceError;

/// Locks the asset row `FOR UPDATE` and returns it: `NotFound` when absent,
/// `AssetTrashed` when `trashed_at` is set. Every asset mutation calls this first.
pub async fn lock_live_asset(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<AssetRow, WorkspaceError> {
    todo!()
}

/// The same with `FOR SHARE`, for readers that then write beside the row: duplicate
/// (on the source) and CRDT writes that need the asset row.
pub async fn lock_live_asset_shared(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<AssetRow, WorkspaceError> {
    todo!()
}
