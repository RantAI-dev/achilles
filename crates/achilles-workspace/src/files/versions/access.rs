//! Who may use a file's history, and which assets have one.

use achilles_core::asset_kind::AssetKind;
use sqlx::{PgConnection, Postgres, Transaction};
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Opens a read-only snapshot and judges an editor of a live file in it, so what the caller
    /// reads next is the state they were judged on: a grant removed meanwhile is never mixed
    /// with the membership before it, nor a later version with an access already lost.
    pub(super) async fn editor_snapshot(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<Transaction<'static, Postgres>, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;
        let (live, active) = self.live_caller_on(&mut tx, caller).await?;
        if !self
            .check_asset_on(&mut tx, &live, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if !active
            || !self
                .check_asset_on(&mut tx, &live, asset_id, "editor")
                .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        live_file(&row)?;
        Ok(tx)
    }

    /// The start of every write of a version: the file's row `FOR UPDATE` and the access rows,
    /// then an editor of a live file. Returns the caller with the role read under the locks.
    pub(super) async fn lock_editable_file(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<WorkspaceCaller, WorkspaceError> {
        let (caller, row) = self
            .lock_viewed_asset_with(conn, caller, asset_id, AssetRowLock::Update)
            .await?;
        if !self
            .check_asset_on(conn, &caller, asset_id, "editor")
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        live_file(&row)?;
        Ok(caller)
    }
}

/// `409 conflict` for a kind that has no versions, then `409 asset_trashed`.
fn live_file(row: &AssetRow) -> Result<(), WorkspaceError> {
    if row.kind != AssetKind::File {
        return Err(WorkspaceError::Conflict("Only a Drive file has versions."));
    }
    if row.trashed_at.is_some() {
        return Err(WorkspaceError::AssetTrashed);
    }
    Ok(())
}
