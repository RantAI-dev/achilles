//! `DELETE /v1/workspace/assets/{assetId}/share-links/{linkId}` (W4-2b, PR C, Behaviour 17): sets
//! `revoked_at` and `revoked_by`, and emits one `share_link.revoked` with reason `revoked`. A link
//! that is already revoked answers the same and emits nothing more.

use serde_json::json;
use uuid::Uuid;

use super::outbox::{REASON_REVOKED, write_revoked};
use super::read;
use crate::WorkspaceService;
use crate::assets::lock_live_asset;
use crate::assets::sharing::grant_ceiling;
use crate::assets::view::{AccessContext, load_view_with_access};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Revokes one link on `asset_id`. Idempotent.
    pub async fn revoke_share_link(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        link_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        // The same gate as a change, in the same order: the link row lock first, then the share
        // locks on the rows whose removals replace access, then the access read — on the
        // caller's role as locked in the database, not the session's copy. The link's absence
        // is only answered after the ceiling check, as on a change.
        let locked = read::by_id_locked(&mut tx, caller.org_id, asset_id, link_id).await?;
        let fresh_role =
            super::gate::lock_access_inputs(&mut tx, caller.org_id, caller.user_id, &row).await?;
        let fresh_caller = WorkspaceCaller {
            role: fresh_role,
            ..caller.clone()
        };
        let ctx = WorkspaceContext::new(&fresh_caller, self.perm.as_ref(), &self.hooks);
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        grant_ceiling(&access, &row, &view)?;
        let link = locked.ok_or(WorkspaceError::NotFound)?;
        if link.revoked {
            tx.commit().await?;
            return Ok(());
        }
        sqlx::query(
            "UPDATE workspace_share_links \
             SET revoked_at = now(), revoked_by = $2, updated_at = now() \
             WHERE id = $1",
        )
        .bind(link_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
        fresh_caller
            .audit(
                &mut tx,
                "workspace.share_link_revoked",
                "asset",
                asset_id,
                json!({ "shareLinkId": link_id }),
            )
            .await?;
        write_revoked(&mut tx, caller.org_id, asset_id, link_id, REASON_REVOKED).await?;
        tx.commit().await?;
        self.wake_outbox();
        Ok(())
    }
}
