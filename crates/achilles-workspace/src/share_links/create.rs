//! `POST /v1/workspace/assets/{assetId}/share-links` (W4-2b, PR C, Behaviour 15): creates one link
//! with a token shown once. Needs `canShare` and a non-guest caller; the role is at most the
//! caller's own; `expiresAt` is in the future and at most 365 days ahead.

use uuid::Uuid;

use super::{CreateShareLink, CreatedShareLink, not_yet};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Creates one link on `asset_id`. Refused with `Conflict` for the 21st live link.
    pub async fn create_share_link(
        &self,
        _caller: &WorkspaceCaller,
        _asset_id: Uuid,
        _input: CreateShareLink,
    ) -> Result<CreatedShareLink, WorkspaceError> {
        Err(not_yet())
    }
}
