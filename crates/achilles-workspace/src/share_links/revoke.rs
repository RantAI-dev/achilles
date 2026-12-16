//! `DELETE /v1/workspace/assets/{assetId}/share-links/{linkId}` (W4-2b, PR C, Behaviour 17): sets
//! `revoked_at` and `revoked_by`, and emits one `share_link.revoked` with reason `revoked`. A link
//! that is already revoked answers the same and emits nothing more.

use uuid::Uuid;

use super::not_yet;
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Revokes one link on `asset_id`. Idempotent.
    pub async fn revoke_share_link(
        &self,
        _caller: &WorkspaceCaller,
        _asset_id: Uuid,
        _link_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        Err(not_yet())
    }
}
