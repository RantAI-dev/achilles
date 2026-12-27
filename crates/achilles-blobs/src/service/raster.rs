//! What a stored blob is as a raster image, read from the first bytes of its object.

use super::*;

/// How much of an object is read for its dimensions. A phone JPEG carries Exif and ICC segments
/// longer than the sniff prefix before its frame header.
const RASTER_HEAD_BYTES: usize = 1024 * 1024;

/// The sniffed type and the header dimensions of a raster image within
/// [`image_dims::EMBEDDED_IMAGE_MAX_PX`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RasterImage {
    pub content_type: &'static str,
    pub width: u32,
    pub height: u32,
}

/// Whether a sniffed type is one a document can embed: JPEG, PNG, WebP or GIF. SVG never is.
#[must_use]
pub fn is_raster_type(content_type: &str) -> bool {
    matches!(
        content_type,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    )
}

/// The raster image `head`, the first bytes of an object, says it is; `None` when it is not one,
/// or its header is unreadable or names too large a picture.
#[must_use]
pub fn raster_image_of(head: &[u8]) -> Option<RasterImage> {
    let content_type = sniff::detect_file(head).filter(|found| is_raster_type(found))?;
    let (width, height) = image_dims::image_dimensions(head)?;
    let side = 1..=image_dims::EMBEDDED_IMAGE_MAX_PX;
    (side.contains(&width) && side.contains(&height)).then_some(RasterImage {
        content_type,
        width,
        height,
    })
}

impl BlobService {
    /// The largest blob this service accepts now. A stored one may be larger: the limit can be
    /// lowered, and multipart files have their own.
    #[must_use]
    pub fn max_size_bytes(&self) -> u64 {
        self.config.max_size_bytes
    }

    /// Reads the head of a ready blob and says which raster image it is; `None` when it is not
    /// one, or its header is unreadable or too large a picture. A blob stored as another type is
    /// refused without a read. Checks no permission: the caller authorises first.
    pub async fn probe_raster(
        &self,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> Result<Option<RasterImage>, BlobError> {
        let row = self.load_row(org_id, blob_id).await?;
        if row.status != BlobStatus::Ready {
            return Err(BlobError::Conflict);
        }
        if !row.detected_type.as_deref().is_some_and(is_raster_type) {
            return Ok(None);
        }
        let key = row
            .storage_key
            .ok_or_else(|| BlobError::Internal("ready blob missing storage_key".to_owned()))?;
        let read = self.store.read_head(&key, RASTER_HEAD_BYTES);
        match tokio::time::timeout(self.config.timeout, read).await {
            Ok(Ok(head)) => Ok(raster_image_of(&head)),
            Ok(Err(StoreError::Missing)) => Err(BlobError::NotFound),
            Ok(Err(StoreError::Upstream(cause))) => Err(BlobError::Upstream(cause)),
            Ok(Err(StoreError::Timeout)) | Err(_) => Err(BlobError::Timeout),
            Ok(Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts))) => {
                Err(BlobError::Upstream(err.to_string()))
            }
        }
    }
}
