//! The small copy of a room photo that the browser uploads next to it, and the variant a download
//! picks. The thumbnail is an ordinary blob: the server checks its bytes and size, nothing decodes
//! it.

use achilles_contacts::ContactsError;
use achilles_core::error::FieldError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::room_media::MediaKind;

/// Largest accepted thumbnail, in bytes (256 KiB).
pub const MAX_THUMBNAIL_BYTES: i64 = 262_144;

/// Which blob a download serves: the photo or video itself, or its thumbnail when it has one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadVariant {
    Original,
    Thumbnail,
}

/// Checks a thumbnail blob the caller owns and locks it `FOR SHARE`, in the caller's transaction.
/// It must be ready, of an image type equal to its declared type, and at most
/// `MAX_THUMBNAIL_BYTES`.
pub async fn check_thumbnail(
    conn: &mut PgConnection,
    org_id: Uuid,
    thumbnail_blob_id: Uuid,
) -> Result<(), ContactsError> {
    let blob: Option<(String, Option<String>, String, i64)> = sqlx::query_as(
        "SELECT status, detected_type, content_type, size \
         FROM blobs WHERE org_id = $1 AND id = $2 FOR SHARE",
    )
    .bind(org_id)
    .bind(thumbnail_blob_id)
    .fetch_optional(&mut *conn)
    .await?;
    let (status, detected, content_type, size_bytes) = blob.ok_or(ContactsError::NotFound)?;
    let is_image = detected
        .as_deref()
        .and_then(MediaKind::of_media_type)
        .is_some_and(|kind| kind == MediaKind::Image);
    if status != "ready" || !is_image || detected.as_deref() != Some(content_type.as_str()) {
        return Err(ContactsError::UnsupportedMediaType);
    }
    if size_bytes > MAX_THUMBNAIL_BYTES {
        return Err(ContactsError::PayloadTooLarge);
    }
    Ok(())
}

/// The field error for a thumbnail that cannot be attached with its photo.
#[must_use]
pub fn thumbnail_field_error(message: &str) -> ContactsError {
    ContactsError::Invalid(vec![FieldError {
        field: "/thumbnailBlobId".to_owned(),
        code: "invalid".to_owned(),
        message: message.to_owned(),
    }])
}
