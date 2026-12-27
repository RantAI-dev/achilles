//! The error of every CRDT operation. Messages are for the server log; a response carries no text.

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::StorageHookError;

use crate::extract::ExtractError;

/// Why a CRDT operation failed.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum CrdtError {
    /// The asset does not exist in the org.
    #[error("asset not found")]
    AssetNotFound,
    /// The asset is in the trash, so it takes no new updates.
    #[error("asset is in the trash")]
    AssetTrashed,
    /// The head is at another generation; `current` is the head's generation.
    #[error("generation is stale; the head is at generation {current}")]
    StaleGeneration { current: i64 },
    /// The append batch holds no update.
    #[error("empty update batch")]
    EmptyBatch,
    /// One update of the batch holds no byte.
    #[error("empty update")]
    EmptyUpdate,
    /// The batch holds more updates than `max_batch_updates`.
    #[error("update batch too large")]
    BatchTooLarge,
    /// One update is longer than `max_update_bytes`.
    #[error("update too large")]
    UpdateTooLarge,
    /// One update is not a Yjs v1 update.
    #[error("update is not a valid Yjs v1 update")]
    InvalidUpdate,
    /// The snapshot payload is missing, or its bytes live in an object store that is not wired.
    #[error("snapshot payload is not available")]
    SnapshotUnavailable,
    /// The stored snapshot bytes do not match the size or the SHA-256 of their metadata.
    #[error("snapshot payload does not match its metadata")]
    SnapshotCorrupt,
    /// A blob that new content shows is not ready or not there, so it cannot be pinned.
    #[error("a blob of the content is not available")]
    BlobUnavailable,
    /// The snapshot is longer than `max_snapshot_bytes`, so nothing is written.
    #[error("snapshot is too large")]
    SnapshotTooLarge,
    /// No extractor is registered for the asset kind, so the asset is never compacted.
    #[error("no compaction extractor for asset kind {0:?}")]
    NoExtractor(AssetKind),
    /// The merged document still has pending structs or a pending delete set.
    #[error("merged document has pending structs")]
    PendingStructs,
    /// The extractor failed.
    #[error(transparent)]
    Extract(#[from] ExtractError),
    /// A storage hook failed.
    #[error(transparent)]
    Hook(#[from] StorageHookError),
    /// A database error.
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}
