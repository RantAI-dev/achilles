//! `GET /v1/workspace/assets/{assetId}/share-links` (W4-2b, PR C, Behaviour 16): the links on one
//! asset with their status and no token. Needs `canShare` and a non-guest caller.

use std::collections::HashMap;

use uuid::Uuid;

use super::ShareLinkList;
use super::read;
use super::standing::status_of;
use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::sharing::grant_ceiling;
use crate::assets::view::{AccessContext, load_view_with_access};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Lists the links on `asset_id`, newest first, `limit` at a time.
    pub async fn list_share_links(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        limit: i64,
        cursor: Option<&str>,
    ) -> Result<ShareLinkList, WorkspaceError> {
        caller.require_not_guest()?;
        self.require_viewable(caller, asset_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        grant_ceiling(&access, &row, &view)?;
        let page = read::page(&mut tx, caller.org_id, asset_id, limit, cursor).await?;
        let mut standings = HashMap::new();
        let mut data = Vec::with_capacity(page.links.len());
        for link in &page.links {
            let status = status_of(&mut tx, &ctx, &row, link, &mut standings).await?;
            data.push(read::share_link(link, status));
        }
        tx.commit().await?;
        Ok(ShareLinkList {
            data,
            next_cursor: page.next_cursor,
        })
    }
}
