//! `PATCH /v1/workspace/assets/{assetId}/share-links/{linkId}` (W4-2b, PR C, Behaviour 17): changes
//! a link's role or expiry. Lowering the role or moving the expiry earlier revokes the link's open
//! tabs through `share_link.revoked`; raising writes nothing. Same caps as create: the role is at
//! most the caller's own, the expiry passes the `expiresAt` rule, and a link brought back to life
//! counts against the live-link cap.

use std::collections::HashMap;

use serde_json::json;
use uuid::Uuid;

use super::expiry::check_expiry;
use super::outbox::{REASON_EXPIRY_SHORTENED, REASON_ROLE_LOWERED, write_revoked};
use super::read::{self, missing_row};
use super::standing::status_of;
use super::{LIVE_LINKS_FULL, MAX_LIVE_LINKS, ShareLink, UpdateShareLink};
use crate::WorkspaceService;
use crate::assets::grants::AssetRole;
use crate::assets::lock_live_asset;
use crate::assets::sharing::grant_ceiling;
use crate::assets::view::{AccessContext, load_view_with_access};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Changes one link on `asset_id`; the same caps as create apply to the new values. A revoked
    /// link is refused with `Conflict`: it is no longer a link anyone may change.
    pub async fn update_share_link(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        link_id: Uuid,
        input: UpdateShareLink,
    ) -> Result<ShareLink, WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        let ceiling = grant_ceiling(&access, &row, &view)?;
        if input.role.is_some_and(|role| role > ceiling) {
            return Err(WorkspaceError::PermissionDenied);
        }
        if let Some(raw) = &input.expires_at {
            check_expiry(&mut tx, raw).await?;
        }
        let old = read::by_id_locked(&mut tx, caller.org_id, asset_id, link_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        if old.revoked {
            return Err(WorkspaceError::Conflict("The share link is revoked."));
        }
        // A new expiry on a link that already expired brings it back to life: the cap applies.
        if old.expired
            && input.expires_at.is_some()
            && read::live_count(&mut tx, caller.org_id, asset_id, Some(link_id)).await?
                >= MAX_LIVE_LINKS
        {
            return Err(WorkspaceError::Conflict(LIVE_LINKS_FULL));
        }
        let shortened = match &input.expires_at {
            Some(raw) => read::expiry_moves_earlier(&mut tx, link_id, raw).await?,
            None => false,
        };
        let new_role = input.role.unwrap_or(old.role);
        let lowered = new_role < old.role;

        sqlx::query(
            "UPDATE workspace_share_links \
             SET role = COALESCE($2, role), \
                 expires_at = COALESCE($3::timestamptz, expires_at), \
                 updated_at = now() \
             WHERE id = $1",
        )
        .bind(link_id)
        .bind(input.role.map(AssetRole::as_str))
        .bind(input.expires_at.as_deref())
        .execute(&mut *tx)
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.share_link_changed",
                "asset",
                asset_id,
                json!({
                    "shareLinkId": link_id,
                    "from": old.role.as_str(),
                    "to": new_role.as_str(),
                    "expiresAt": input.expires_at,
                }),
            )
            .await?;
        // One event per change: a lowered role is the stronger reason when both happen.
        let reason = if lowered {
            Some(REASON_ROLE_LOWERED)
        } else if shortened {
            Some(REASON_EXPIRY_SHORTENED)
        } else {
            None
        };
        if let Some(reason) = reason {
            write_revoked(&mut tx, caller.org_id, asset_id, link_id, reason).await?;
        }

        let updated = read::by_id(&mut tx, caller.org_id, asset_id, link_id)
            .await?
            .ok_or_else(missing_row)?;
        let status = status_of(&mut tx, &ctx, &row, &updated, &mut HashMap::new()).await?;
        tx.commit().await?;
        if reason.is_some() {
            self.wake_outbox();
        }
        Ok(read::share_link(&updated, status))
    }
}
