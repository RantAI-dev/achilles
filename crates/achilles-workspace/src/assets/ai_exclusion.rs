//! Setting one asset's per-file AI exclusion, for org owners and admins who can
//! already view the asset. No admin bypass: a caller with no viewer standing on
//! the asset reads `404`, exactly as for a missing asset.

use achilles_auth::OrgRole;
use achilles_contacts::MembershipStatus;
use serde_json::json;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetView;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::view::load_view;
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Sets `ai_excluded` on one live asset, auditing `asset_ai_exclusion_updated`
    /// only when the value changes. The viewer check runs before the lock (a
    /// non-viewer reads `404`, trashed or not) and again under it, so a caller who
    /// lost access while waiting for the row lock is refused as unseen; the org
    /// role is re-read from the live membership under the same lock, so an admin
    /// deactivated or demoted while waiting is refused too.
    pub async fn set_asset_ai_exclusion(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        ai_excluded: bool,
    ) -> Result<AssetView, WorkspaceError> {
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::Update)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        if !self
            .check_asset_on(&mut tx, caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if row.trashed_at.is_some() {
            return Err(WorkspaceError::AssetTrashed);
        }
        let membership =
            achilles_contacts::find_membership(&mut *tx, caller.org_id, caller.user_id).await?;
        match membership {
            Some(found)
                if found.status == MembershipStatus::Active
                    && matches!(found.role, OrgRole::Owner | OrgRole::Admin) => {}
            _ => return Err(WorkspaceError::PermissionDenied),
        }
        if row.ai_excluded == ai_excluded {
            let view = load_view(&mut tx, &ctx, &row).await?;
            tx.commit().await?;
            return Ok(view);
        }
        let from = row.ai_excluded;
        sqlx::query(
            "UPDATE workspace_assets SET ai_excluded = $1, updated_at = now() \
             WHERE org_id = $2 AND id = $3",
        )
        .bind(ai_excluded)
        .bind(caller.org_id)
        .bind(asset_id)
        .execute(&mut *tx)
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.asset_ai_exclusion_updated",
                "asset",
                asset_id,
                json!({ "from": from, "to": ai_excluded }),
            )
            .await?;
        let updated = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let view = load_view(&mut tx, &ctx, &updated).await?;
        tx.commit().await?;
        Ok(view)
    }
}
