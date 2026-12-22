//! `POST /v1/workspace/assets/{assetId}/share-links` (W4-2b, PR C, Behaviour 15): creates one link
//! with a token shown once. Needs `canShare` and a non-guest caller; the role is at most the
//! caller's own; `expiresAt` is in the future and at most 365 days ahead. The asset row lock counts
//! the live links, so two creates cannot both pass the cap.

use serde_json::json;
use uuid::Uuid;

use super::expiry::check_expiry;
use super::read::{self, missing_row};
use super::{CreateShareLink, CreatedShareLink, LIVE_LINKS_FULL, MAX_LIVE_LINKS, ShareLinkStatus};
use crate::WorkspaceService;
use crate::assets::lock_live_asset;
use crate::assets::sharing::grant_ceiling;
use crate::assets::view::{AccessContext, load_view_with_access};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Creates one link on `asset_id`. Refused with `Conflict` for the 21st live link.
    pub async fn create_share_link(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        input: CreateShareLink,
    ) -> Result<CreatedShareLink, WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        // Same gate as a change: share locks on the rows whose removals replace access, taken
        // before access is read, so a removal cannot land between the check and the insert. The
        // gate also returns the caller's role as locked in the database, replacing the
        // session's copy for every check and the audit row below.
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
        if input.role > ceiling {
            return Err(WorkspaceError::PermissionDenied);
        }
        if let Some(raw) = &input.expires_at {
            check_expiry(&mut tx, raw).await?;
        }
        let live = read::live_count(&mut tx, caller.org_id, asset_id, None).await?;
        if live >= MAX_LIVE_LINKS {
            return Err(WorkspaceError::Conflict(LIVE_LINKS_FULL));
        }

        let token = achilles_auth::token::generate();
        let token_hash = achilles_auth::token::stored_hash(&token);
        let link_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO workspace_share_links \
             (id, org_id, asset_id, token_hash, role, audience, expires_at, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8)",
        )
        .bind(link_id)
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(token_hash.as_slice())
        .bind(input.role.as_str())
        .bind(input.audience.as_str())
        .bind(input.expires_at.as_deref())
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
        let stored = read::by_id(&mut tx, caller.org_id, asset_id, link_id)
            .await?
            .ok_or_else(missing_row)?;
        fresh_caller
            .audit(
                &mut tx,
                "workspace.share_link_created",
                "asset",
                asset_id,
                json!({
                    "shareLinkId": link_id,
                    "role": input.role.as_str(),
                    "audience": input.audience.as_str(),
                    "expiresAt": stored.expires_at,
                }),
            )
            .await?;
        tx.commit().await?;
        // The caller passed every check above, so the link's creator qualifies: it is live.
        Ok(CreatedShareLink {
            link: read::share_link(&stored, ShareLinkStatus::Live),
            url: format!("/share/{token}"),
            token,
        })
    }
}
