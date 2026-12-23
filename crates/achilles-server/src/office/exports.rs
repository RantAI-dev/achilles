//! The one way a finished Office export reaches a person.

use achilles_blobs::BlobService;
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_office::format::OfficeFormat;
use achilles_workspace::{WorkspaceCaller, WorkspaceService};
use bytes::Bytes;
use serde::Serialize;
use uuid::Uuid;

/// Something the source holds that the exported file does not.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DroppedFeature {
    pub feature: String,
    pub count: u64,
}

/// A stored export and where to fetch it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OfficeExportView {
    pub id: String,
    pub format: String,
    pub filename: String,
    pub url: String,
    pub url_expires_at: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dropped: Vec<DroppedFeature>,
}

#[allow(clippy::too_many_arguments, clippy::unused_async, reason = "stub")]
pub async fn store_export(
    _blobs: &BlobService,
    _workspace: &WorkspaceService,
    _caller: &WorkspaceCaller,
    _asset_id: Uuid,
    _kind: AssetKind,
    _format: OfficeFormat,
    _name: impl FnOnce(&str) -> String,
    _bytes: Bytes,
    _dropped: Vec<DroppedFeature>,
) -> Result<OfficeExportView, ApiError> {
    Err(ApiError::new(ErrorCode::Internal))
}
