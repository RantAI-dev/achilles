//! Drive files: who may start a Workspace upload, attaching a ready blob as
//! version 1 of a file asset, browser thumbnails on their own route, the Drive duplicate
//! hook, the images registered on a Doc or Slide, and the target of an Office import. Every
//! transaction here follows the canonical lock order
//! `organizations (FOR KEY SHARE) -> workspace_assets -> workspace_org_storage ->
//! workspace_upload_reservations -> blobs -> workspace_blob_refs`, and every writer of the
//! ledger locks the org's `workspace_org_storage` row before its delta.

pub mod attach;
pub mod download;
pub mod duplicate;
pub mod images;
pub mod import_target;
pub mod thumbnail;
pub mod upload_target;
pub mod versions;

pub use duplicate::DriveDuplicateHook;
pub use thumbnail::ThumbnailPrep;
pub use versions::{
    FILE_VERSION_THINNING_FIRST_DELAY, FILE_VERSION_THINNING_INTERVAL, FileVersionThinningCursor,
    FileVersionThinningLimits, FileVersionThinningOutcome, FileVersionThinningReport,
    run_file_version_thinning_loop, run_file_version_thinning_once,
};

use achilles_blobs::BlobError;
use achilles_core::workspace_hooks::StorageHookError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::error::WorkspaceError;
use crate::hooks::AssetCreateRefusal;
use crate::storage::{OrgStorage, used_bytes};

/// The storage-limit refusal: `409 workspace_storage_limit_reached`, and the one error
/// `retry_after_prune` may cure by pruning expired reservations.
pub(crate) fn storage_limit_reached() -> WorkspaceError {
    WorkspaceError::CreateRefused(AssetCreateRefusal::StorageLimitReached)
}

impl WorkspaceService {
    /// Refuses bytes that start to count now and do not fit the org quota. The caller holds the
    /// org storage row, whose counters are `storage`.
    pub(crate) async fn require_room(
        &self,
        conn: &mut PgConnection,
        org_id: Uuid,
        storage: &OrgStorage,
        size_bytes: i64,
    ) -> Result<(), WorkspaceError> {
        let used = used_bytes(conn, org_id, storage, self.hooks.quota_contributors()).await?;
        let limit = self.hooks.storage_quota_bytes().unwrap_or(u64::MAX);
        if within_limit(used, size_bytes, limit) {
            Ok(())
        } else {
            Err(storage_limit_reached())
        }
    }
}

/// Maps a blob failure onto the workspace error the caller answers with. Internal causes stay
/// log-only hook errors; the client sees the registered code and message, never SQL or S3 text.
pub(crate) fn from_blob_error(err: BlobError) -> WorkspaceError {
    match err {
        BlobError::NotFound => WorkspaceError::NotFound,
        BlobError::Denied => WorkspaceError::PermissionDenied,
        BlobError::Conflict => WorkspaceError::Conflict("This upload is not ready to use yet."),
        BlobError::StorageLimitReached => storage_limit_reached(),
        BlobError::Invalid(fields) => WorkspaceError::Invalid(fields),
        BlobError::TooLarge => {
            WorkspaceError::field("/body", "invalid", "The upload exceeds the maximum size.")
        }
        other => WorkspaceError::Hook(StorageHookError {
            hook: "workspace_files",
            message: other.to_string(),
            is_retryable: false,
        }),
    }
}

/// Whether `used + size` fits `limit`; an overflowing sum never fits.
pub(crate) fn within_limit(used: u64, size_bytes: i64, limit: u64) -> bool {
    let Ok(size) = u64::try_from(size_bytes) else {
        return false;
    };
    used.checked_add(size).is_some_and(|total| total <= limit)
}
