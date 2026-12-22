//! Moving an asset between My Drive and a Space: the one function that rewrites its
//! location and location-dependent tuples together.

use achilles_perm::PgTupleWriter;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_live_asset, owner_subject};
use crate::assets::view::load_view;
use crate::assets::{AssetRow, AssetView};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::tuples::{asset_owner_tuples, diff};

/// Rewrites `space_id` and `updated_at`, deletes the old `parent` tuple and writes the
/// new one, and writes or deletes the owner's `editor` tuple, all together. The caller
/// holds the asset row locked and has already judged both ends of the move.
pub async fn set_location(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    asset: &AssetRow,
    new_space_id: Option<Uuid>,
) -> Result<AssetRow, WorkspaceError> {
    if asset.space_id == new_space_id {
        return Ok(asset.clone());
    }
    let owner = owner_subject(&mut *conn, asset.org_id, asset.owner_id).await?;
    let old = asset_owner_tuples(asset.org_id, asset.id, &owner, asset.space_id);
    let new = asset_owner_tuples(asset.org_id, asset.id, &owner, new_space_id);
    let (to_write, to_delete) = diff(&old, &new);
    let org = ctx.caller.org()?;
    let audit_ctx = ctx.caller.audit_context()?;
    if !to_write.is_empty() {
        PgTupleWriter::write(conn, org, &audit_ctx, &to_write).await?;
    }
    if !to_delete.is_empty() {
        PgTupleWriter::delete(conn, org, &audit_ctx, &to_delete).await?;
    }
    sqlx::query(
        "UPDATE workspace_assets SET space_id = $1, updated_at = now() \
         WHERE org_id = $2 AND id = $3",
    )
    .bind(new_space_id)
    .bind(asset.org_id)
    .bind(asset.id)
    .execute(&mut *conn)
    .await?;
    fetch_asset_row(&mut *conn, asset.org_id, asset.id, AssetRowLock::None)
        .await?
        .ok_or(WorkspaceError::NotFound)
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
        // Viewer before the live lock: a trashed asset the caller cannot view is 404, not 409.
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        let is_owner = row.owner_id == caller.user_id;
        // Source end: a guest moves only their own My Drive assets (into a Space they
        // edit); a guest-owned asset inside a Space stays there, so a copy cannot outlive
        // Space access in My Drive. A My Drive asset moves only for its owner; a Space
        // asset needs editor on its Space (owning is not enough).
        if caller.is_guest() {
            if !is_owner || row.space_id.is_some() {
                return Err(WorkspaceError::PermissionDenied);
            }
        } else if row.space_id.is_none() {
            if !is_owner {
                return Err(WorkspaceError::PermissionDenied);
            }
        } else if let Some(old_space) = row.space_id
            && !self
                .check_space_on(&mut tx, caller, old_space, "editor")
                .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        // Same place: nothing is written.
        if space_id == row.space_id {
            let view = load_view(&mut tx, &ctx, &row).await?;
            tx.commit().await?;
            return Ok(view);
        }
        // Destination end: a Space needs editor there (404 when unseen, 403 when view
        // only); My Drive needs the owner.
        if let Some(dest_space) = space_id {
            let locked: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR SHARE",
            )
            .bind(caller.org_id)
            .bind(dest_space)
            .fetch_optional(&mut *tx)
            .await?;
            if locked.is_none() {
                return Err(WorkspaceError::NotFound);
            }
            if !self
                .check_space_on(&mut tx, caller, dest_space, "viewer")
                .await?
            {
                return Err(WorkspaceError::NotFound);
            }
            if !self
                .check_space_on(&mut tx, caller, dest_space, "editor")
                .await?
            {
                return Err(WorkspaceError::PermissionDenied);
            }
        } else if !is_owner {
            return Err(WorkspaceError::PermissionDenied);
        }

        let from_space = row.space_id;
        let updated = set_location(&mut tx, &ctx, &row, space_id).await?;
        caller
            .audit(
                &mut tx,
                "workspace.asset_moved",
                "asset",
                asset_id,
                json!({ "fromSpaceId": from_space, "toSpaceId": space_id }),
            )
            .await?;
        let view = load_view(&mut tx, &ctx, &updated).await?;
        tx.commit().await?;
        // The location change deleted a tuple (the old parent or the owner editor),
        // which emitted `permission.revoked` outbox rows.
        self.wake_outbox();
        Ok(view)
    }
}
