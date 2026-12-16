//! `GET /v1/workspace/assets/{assetId}/share-links` (W4-2b, PR C, Behaviour 16): the links on one
//! asset with their status and no token. Needs `canShare` and a non-guest caller.

use uuid::Uuid;

use super::{ShareLinkList, not_yet};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Lists the links on `asset_id`, newest first, `limit` at a time.
    pub async fn list_share_links(
        &self,
        _caller: &WorkspaceCaller,
        _asset_id: Uuid,
        _limit: i64,
        _cursor: Option<&str>,
    ) -> Result<ShareLinkList, WorkspaceError> {
        Err(not_yet())
    }
}
