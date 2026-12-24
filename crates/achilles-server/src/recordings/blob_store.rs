//! Adapter from [`achilles_blobs::BlobService`] to [`achilles_meetings::RecordingBlobStore`].

use std::sync::Arc;

use achilles_blobs::{BlobError, BlobService, NewServerObject};
use achilles_meetings::{
    BoxFuture, NewRecordingBlob, RecordingBlobStore, RecordingFileType, RecordingStoreError,
    VerifiedRecording,
};
use sqlx::PgConnection;
use uuid::Uuid;

/// [`RecordingBlobStore`] backed by [`BlobService`] server-object operations.
#[derive(Clone, Debug)]
pub struct BlobServiceRecordingStore {
    blobs: Arc<BlobService>,
}

impl BlobServiceRecordingStore {
    /// Wraps `blobs` for use by the recording hash worker.
    #[must_use]
    pub fn new(blobs: Arc<BlobService>) -> Self {
        Self { blobs }
    }
}

impl RecordingBlobStore for BlobServiceRecordingStore {
    fn verify<'a>(
        &'a self,
        storage_key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedRecording, RecordingStoreError>> {
        Box::pin(async move {
            let allowed = RecordingFileType::ALL.map(RecordingFileType::content_type);
            let verified = self
                .blobs
                .verify_server_object_of(storage_key, &allowed, max_bytes)
                .await
                .map_err(map_blob_error)?;
            let file_type = RecordingFileType::ALL
                .into_iter()
                .find(|kind| kind.content_type() == verified.content_type)
                .ok_or_else(|| {
                    RecordingStoreError::Invalid("unknown recording file type".to_owned())
                })?;
            Ok(VerifiedRecording {
                size_bytes: verified.size_bytes,
                sha256: verified.sha256,
                file_type,
            })
        })
    }

    fn insert_blob<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        blob: NewRecordingBlob<'a>,
    ) -> BoxFuture<'a, Result<Uuid, RecordingStoreError>> {
        Box::pin(async move {
            let inserted = self
                .blobs
                .insert_verified_object_in_tx(
                    conn,
                    NewServerObject {
                        org_id: blob.org_id,
                        storage_key: blob.storage_key,
                        filename: blob.filename,
                        content_type: blob.verified.file_type.content_type(),
                        detected_type: blob.verified.file_type.content_type(),
                        size_bytes: blob.verified.size_bytes,
                        sha256: blob.verified.sha256,
                    },
                )
                .await
                .map_err(map_blob_error)?;
            Ok(inserted.id)
        })
    }

    fn delete_object<'a>(
        &'a self,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move {
            self.blobs
                .delete_server_object(storage_key)
                .await
                .map_err(map_blob_error)
        })
    }
}

fn map_blob_error(err: BlobError) -> RecordingStoreError {
    match err {
        BlobError::NotFound => RecordingStoreError::Missing,
        BlobError::Invalid(fields) => {
            let detail = fields
                .iter()
                .map(|f| format!("{}: {}", f.field, f.code))
                .collect::<Vec<_>>()
                .join(", ");
            if detail.is_empty() {
                RecordingStoreError::Invalid("invalid recording object".to_owned())
            } else {
                RecordingStoreError::Invalid(detail)
            }
        }
        BlobError::TooLarge => RecordingStoreError::Invalid(err.to_string()),
        // Conflict means a blob row already exists for this key (unique violation on insert);
        // retrying up to the hash worker's attempt cap re-checks before giving up.
        BlobError::Conflict
        | BlobError::Denied
        | BlobError::StorageLimitReached
        | BlobError::RateLimited { .. }
        | BlobError::TooManyUploads
        | BlobError::Upstream(_)
        | BlobError::Timeout
        | BlobError::Internal(_) => RecordingStoreError::Unavailable(err.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use achilles_core::error::FieldError;

    use super::*;

    #[test]
    fn maps_blob_errors_to_recording_store_errors() {
        assert_eq!(
            map_blob_error(BlobError::NotFound),
            RecordingStoreError::Missing
        );
        assert!(matches!(
            map_blob_error(BlobError::Invalid(vec![FieldError {
                field: "/contentType".to_owned(),
                code: "invalid_format".to_owned(),
                message: "Must match the file contents.".to_owned(),
            }])),
            RecordingStoreError::Invalid(msg) if msg.contains("/contentType: invalid_format")
        ));
        assert!(matches!(
            map_blob_error(BlobError::TooLarge),
            RecordingStoreError::Invalid(_)
        ));
        for transient in [
            BlobError::Conflict,
            BlobError::Denied,
            BlobError::RateLimited {
                retry_after_seconds: 30,
            },
            BlobError::Upstream("s3 503".to_owned()),
            BlobError::Timeout,
            BlobError::Internal("db".to_owned()),
        ] {
            assert!(
                matches!(
                    map_blob_error(transient),
                    RecordingStoreError::Unavailable(_)
                ),
                "expected Unavailable"
            );
        }
    }
}
