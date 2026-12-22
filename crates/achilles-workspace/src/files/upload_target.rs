//! Who may start a Workspace upload, and where. The permission
//! answer comes before any quota reservation exists, so a refused upload reserves nothing.

use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// Where a Workspace upload is headed: the caller's My Drive, one Space, or one Doc or Slide
/// whose embedded images the upload carries (the client registers them, see
/// [`super::images`]; CRDT compaction pins what the content names).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UploadTargetRef {
    Drive,
    Space(Uuid),
    Asset(Uuid),
}

impl WorkspaceService {
    /// Judges one upload start: a Space needs editor there (404 when the caller cannot view
    /// it, 403 when view only); a Doc or Slide needs editor on a live asset of that kind
    /// (404 / 403 the same way, 409 `conflict` for another kind); My Drive needs a non-guest.
    pub async fn check_upload_target(
        &self,
        caller: &WorkspaceCaller,
        target: &UploadTargetRef,
    ) -> Result<(), WorkspaceError> {
        match *target {
            UploadTargetRef::Drive => caller.require_not_guest(),
            UploadTargetRef::Space(space_id) => {
                if !self.check_space(caller, space_id, "viewer").await? {
                    return Err(WorkspaceError::NotFound);
                }
                if !self.check_space(caller, space_id, "editor").await? {
                    return Err(WorkspaceError::PermissionDenied);
                }
                Ok(())
            }
            UploadTargetRef::Asset(asset_id) => {
                if !self.check_asset(caller, asset_id, "viewer").await? {
                    return Err(WorkspaceError::NotFound);
                }
                // Editor right after viewer, before the kind and trash answers, as
                // prepare_thumbnail judges: a viewer learns nothing about the asset's
                // state here beyond what viewing already showed them.
                if !self.check_asset(caller, asset_id, "editor").await? {
                    return Err(WorkspaceError::PermissionDenied);
                }
                // One read needs no transaction: the row comes straight from the pool, so
                // nothing awaits after a commit here.
                let row = fetch_asset_row(&self.pool, caller.org_id, asset_id, AssetRowLock::None)
                    .await?;
                let Some(row) = row else {
                    return Err(WorkspaceError::NotFound);
                };
                if row.kind != AssetKind::Doc && row.kind != AssetKind::Slide {
                    return Err(WorkspaceError::Conflict(
                        "Only a Doc or Slide can receive embedded uploads.",
                    ));
                }
                if row.trashed_at.is_some() {
                    return Err(WorkspaceError::AssetTrashed);
                }
                Ok(())
            }
        }
    }
}
