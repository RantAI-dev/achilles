//! The pictures that may leave with an export of an asset, read from object storage.

use std::time::Duration;

use achilles_blobs::{ObjectStore, StoreError};
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_workspace::assets::ExportImage;
use achilles_workspace::{WorkspaceCaller, WorkspaceService};
use uuid::Uuid;

/// The longest one picture may take to arrive from object storage.
const PICTURE_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// What a client waits before it asks again when the object store did not answer.
const STORE_RETRY_AFTER_SECONDS: u64 = 5;

/// One picture and the pixel size its registration holds.
#[derive(Debug, PartialEq, Eq)]
pub struct ExportPicture {
    pub blob_id: Uuid,
    pub width: u32,
    pub height: u32,
    pub bytes: Vec<u8>,
}

/// The bytes of those of `blob_ids` that may leave with an export of the asset (see
/// [`WorkspaceService::export_images`]). An id that may not is absent from the answer, and so is
/// one whose object is gone. More than `max_total_bytes` of pictures is
/// `413 payload_too_large`, before the first one is read.
pub async fn export_pictures(
    workspace: &WorkspaceService,
    store: &dyn ObjectStore,
    caller: &WorkspaceCaller,
    asset_id: Uuid,
    kind: AssetKind,
    blob_ids: &[Uuid],
    max_total_bytes: u64,
) -> Result<Vec<ExportPicture>, ApiError> {
    let images = workspace
        .export_images(caller, asset_id, kind, blob_ids)
        .await?;
    let total = images.iter().try_fold(0_u64, |total, image| {
        u64::try_from(image.size_bytes)
            .ok()
            .and_then(|size| total.checked_add(size))
    });
    if total.is_none_or(|total| total > max_total_bytes) {
        return Err(ApiError::new(ErrorCode::PayloadTooLarge)
            .with_message("The pictures are too large to export in one file."));
    }
    let mut pictures = Vec::with_capacity(images.len());
    for image in images {
        if let Some(picture) = read(store, image).await? {
            pictures.push(picture);
        }
    }
    Ok(pictures)
}

/// `None` when the object was deleted since the registration was read.
async fn read(
    store: &dyn ObjectStore,
    image: ExportImage,
) -> Result<Option<ExportPicture>, ApiError> {
    let unavailable =
        || ApiError::new(ErrorCode::Unavailable).with_retry_after(STORE_RETRY_AFTER_SECONDS);
    let size = usize::try_from(image.size_bytes).unwrap_or(usize::MAX);
    let read = store.read_head(&image.storage_key, size);
    let bytes = match tokio::time::timeout(PICTURE_READ_TIMEOUT, read).await {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(StoreError::Missing)) => return Ok(None),
        Ok(Err(err)) => return Err(unavailable().with_cause(err.to_string())),
        Err(_) => return Err(unavailable().with_cause("reading a picture timed out")),
    };
    if bytes.len() != size {
        return Err(ApiError::new(ErrorCode::Internal)
            .with_cause("a picture's object is shorter than its blob"));
    }
    Ok(Some(ExportPicture {
        blob_id: image.blob_id,
        width: u32::try_from(image.width).unwrap_or(0),
        height: u32::try_from(image.height).unwrap_or(0),
        bytes,
    }))
}
