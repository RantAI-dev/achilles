//! The error of every CRDT operation. Messages are for the server log; a response carries no text.

use achilles_core::workspace_hooks::StorageHookError;

/// Why a CRDT operation failed.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum CrdtError {
    /// The asset does not exist in the org.
    #[error("asset not found")]
    AssetNotFound,
    /// The snapshot payload is missing, or its bytes live in an object store that is not wired.
    #[error("snapshot payload is not available")]
    SnapshotUnavailable,
    /// The stored snapshot bytes do not match the size or the SHA-256 of their metadata.
    #[error("snapshot payload does not match its metadata")]
    SnapshotCorrupt,
    /// A storage hook failed.
    #[error(transparent)]
    Hook(#[from] StorageHookError),
    /// A database error.
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}
