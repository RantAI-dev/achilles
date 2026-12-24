//! Object storage port for verifying, persisting, and deleting recorded meeting media.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::media::BoxFuture;

/// Maximum verified recording size accepted by the hash worker (4 GiB).
pub const MAX_RECORDING_BYTES: u64 = 4_294_967_296;

/// The two kinds of file a finished recording can be, told by its first bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordingFileType {
    Mp4,
    Webm,
}

impl RecordingFileType {
    pub const ALL: [Self; 2] = [Self::Mp4, Self::Webm];

    #[must_use]
    pub const fn content_type(self) -> &'static str {
        match self {
            Self::Mp4 => "video/mp4",
            Self::Webm => "video/webm",
        }
    }

    /// The ending of the file name a person gets, without the dot.
    #[must_use]
    pub const fn extension(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Webm => "webm",
        }
    }
}

/// Size, digest and kind returned by [`RecordingBlobStore::verify`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VerifiedRecording {
    pub size_bytes: i64,
    pub sha256: [u8; 32],
    pub file_type: RecordingFileType,
}

/// Parameters passed to [`RecordingBlobStore::insert_blob`] inside the finish transaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NewRecordingBlob<'a> {
    pub org_id: Uuid,
    pub storage_key: &'a str,
    pub filename: &'a str,
    pub verified: &'a VerifiedRecording,
}

/// Failures from [`RecordingBlobStore`].
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum RecordingStoreError {
    /// The object does not exist.
    #[error("recording object missing")]
    Missing,
    /// Empty, too large, or neither an MP4 nor a WebM video.
    #[error("invalid recording object: {0}")]
    Invalid(String),
    /// Worth another attempt.
    #[error("recording store unavailable: {0}")]
    Unavailable(String),
}

/// Storage port used by the recording hash worker outside and inside finish transactions.
pub trait RecordingBlobStore: Send + Sync {
    /// Streams the object once: `0 < size <= max_bytes`, first bytes are those of a
    /// [`RecordingFileType`], SHA-256.
    fn verify<'a>(
        &'a self,
        storage_key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedRecording, RecordingStoreError>>;

    /// Inserts the ready blob row in the caller's transaction, with no permission tuple. Returns its id.
    fn insert_blob<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        blob: NewRecordingBlob<'a>,
    ) -> BoxFuture<'a, Result<Uuid, RecordingStoreError>>;

    /// Deletes the object; a missing one counts as done.
    fn delete_object<'a>(
        &'a self,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>>;
}

/// Reads the size of a finished recording file. The recorder control functions use it to check
/// the file a compose run reports before the recording takes that file.
pub trait RecordingOutputStore: Send + Sync {
    /// The size of the stored object in bytes, or [`RecordingStoreError::Missing`] when there
    /// is none under this key.
    fn output_size<'a>(
        &'a self,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<u64, RecordingStoreError>>;
}
