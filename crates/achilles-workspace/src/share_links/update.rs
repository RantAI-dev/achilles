//! `PATCH /v1/workspace/assets/{assetId}/share-links/{linkId}` (W4-2b, PR C, Behaviour 17;
//! W4-35): changes a link's role or expiry. Lowering the role or moving the expiry earlier revokes
//! the link's open tabs through `share_link.revoked`; raising, moving it later and taking the date
//! off write nothing. Same caps as create: the role is at most the caller's own, the expiry
//! passes the `expiresAt` rule, and a link brought back to life counts against the live-link cap.
//!
//! Taking the date off an expired link brings it back, so a revival by `expiresAt: null` runs the
//! same checks as a revival by a new date: the caller still may share the asset (the ceiling
//! below, inside this transaction under the asset lock), the revived role is at most the caller's
//! ceiling, and the live-link cap applies. A revoked link stays a `Conflict`, as today. There is
//! no organization setting for public links or a required end date to apply (the only org policy
//! on the workspace is who may create a Space), so `null` is refused only by those checks.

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
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        // Every lock before the access read: the link row next, then the share locks on the rows
        // whose removals replace access (`gate`). Nothing waits between the read and the write
        // below, so a removal either committed before the read or lands after this commits. The
        // gate also returns the caller's role as locked in the database, replacing the
        // session's copy for every check below. The link's absence is only answered after the
        // checks, as before: 403 and 400 still come ahead of the link's 404.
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
        let ceiling = grant_ceiling(&access, &row, &view)?;
        if input.role.is_some_and(|role| role > ceiling) {
            return Err(WorkspaceError::PermissionDenied);
        }
        // The date being set, if one was sent. Taking the date off (`Some(None)`) has no date to
        // check; it lengthens the link, so it never counts as shortening it.
        let setting = match &input.expires_at {
            Some(Some(raw)) => Some(raw.clone()),
            _ => None,
        };
        let clearing = matches!(input.expires_at, Some(None));
        if let Some(raw) = &setting {
            check_expiry(&mut tx, raw).await?;
        }
        let old = locked.ok_or(WorkspaceError::NotFound)?;
        if old.revoked {
            return Err(WorkspaceError::Conflict("The share link is revoked."));
        }
        let new_role = input.role.unwrap_or(old.role);
        // A changed expiry on a link that already expired brings it back to life, whether the
        // change sets a new date or takes the date off: the revived role must fit the caller's
        // ceiling and the link counts against the cap, as on create.
        let reviving = old.expired && (clearing || setting.is_some());
        if reviving && new_role > ceiling {
            return Err(WorkspaceError::PermissionDenied);
        }
        if reviving
            && read::live_count(&mut tx, caller.org_id, asset_id, Some(link_id)).await?
                >= MAX_LIVE_LINKS
        {
            return Err(WorkspaceError::Conflict(LIVE_LINKS_FULL));
        }
        let shortened = match &setting {
            Some(raw) => read::expiry_moves_earlier(&mut tx, link_id, raw).await?,
            None => false,
        };
        let lowered = new_role < old.role;

        sqlx::query(
            "UPDATE workspace_share_links \
             SET role = COALESCE($2, role), \
                 expires_at = CASE WHEN $4 THEN NULL \
                                   ELSE COALESCE($3::timestamptz, expires_at) END, \
                 updated_at = now() \
             WHERE id = $1",
        )
        .bind(link_id)
        .bind(input.role.map(AssetRole::as_str))
        .bind(setting.as_deref())
        .bind(clearing)
        .execute(&mut *tx)
        .await?;
        let updated = read::by_id(&mut tx, caller.org_id, asset_id, link_id)
            .await?
            .ok_or_else(missing_row)?;
        fresh_caller
            .audit(
                &mut tx,
                "workspace.share_link_changed",
                "asset",
                asset_id,
                json!({
                    "shareLinkId": link_id,
                    "from": old.role.as_str(),
                    "to": new_role.as_str(),
                    "expiresAt": setting,
                    "expiresAtFrom": old.expires_at,
                    "expiresAtTo": updated.expires_at,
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

        let status = status_of(&mut tx, &ctx, &row, &updated, &mut HashMap::new()).await?;
        tx.commit().await?;
        if reason.is_some() {
            self.wake_outbox();
        }
        Ok(read::share_link(&updated, status))
    }
}
