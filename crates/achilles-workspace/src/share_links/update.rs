//! `PATCH /v1/workspace/assets/{assetId}/share-links/{linkId}` (W4-2b, PR C, Behaviour 17): changes
//! a link's role or expiry. Lowering the role or moving the expiry earlier revokes the link's
//! open tabs through `share_link.revoked`; raising writes nothing.

use uuid::Uuid;

use super::{ShareLink, UpdateShareLink, not_yet};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Changes one link on `asset_id`; the same caps as create apply to the new values.
    pub async fn update_share_link(
        &self,
        _caller: &WorkspaceCaller,
        _asset_id: Uuid,
        _link_id: Uuid,
        _input: UpdateShareLink,
    ) -> Result<ShareLink, WorkspaceError> {
        Err(not_yet())
    }
}
