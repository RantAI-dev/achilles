//! Retrying a Workspace write once after a prune frees quota.

use std::future::Future;

use achilles_blobs::BlobError;
use sqlx::PgPool;
use uuid::Uuid;

use super::prune::prune_expired_committed;
use crate::error::WorkspaceError;
use crate::hooks::AssetCreateRefusal;

/// Whether an error is the organization's storage limit, the one error a prune can cure.
pub trait IsStorageLimit {
    fn is_storage_limit(&self) -> bool;
}

impl IsStorageLimit for BlobError {
    fn is_storage_limit(&self) -> bool {
        matches!(self, BlobError::StorageLimitReached)
    }
}

impl IsStorageLimit for WorkspaceError {
    fn is_storage_limit(&self) -> bool {
        matches!(
            self,
            WorkspaceError::CreateRefused(AssetCreateRefusal::StorageLimitReached)
        )
    }
}

/// Runs `op`. When its error is the storage limit, prunes the org in a committed transaction and
/// runs `op` once more if that freed bytes; otherwise returns the first error. A prune that fails
/// is logged and counts as zero bytes freed. Each rejection emits the `workspace_quota_rejected`
/// tracing event with the org and `operation`.
pub async fn retry_after_prune<T, E, F, Fut>(
    pool: &PgPool,
    org_id: Uuid,
    operation: &'static str,
    mut op: F,
) -> Result<T, E>
where
    E: IsStorageLimit,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    let first = match op().await {
        Ok(value) => return Ok(value),
        Err(err) if err.is_storage_limit() => {
            quota_rejected(org_id, operation);
            err
        }
        Err(err) => return Err(err),
    };

    let freed = match prune_expired_committed(pool, org_id).await {
        Ok(outcome) => outcome.released_bytes,
        Err(cause) => {
            tracing::warn!(%org_id, operation, error = %cause, "pruning expired uploads failed");
            0
        }
    };
    if freed <= 0 {
        return Err(first);
    }

    match op().await {
        Ok(value) => Ok(value),
        Err(err) => {
            if err.is_storage_limit() {
                quota_rejected(org_id, operation);
            }
            Err(err)
        }
    }
}

/// Whether a fresh transaction may clear an error: the retryable-error rule of
/// [`super::failure::is_retryable_error`] for database errors, and the hook's own
/// `is_retryable` flag for storage hook errors.
pub trait IsRetryable {
    fn is_retryable(&self) -> bool;
}

impl IsRetryable for WorkspaceError {
    fn is_retryable(&self) -> bool {
        match self {
            WorkspaceError::Hook(cause) => cause.is_retryable,
            WorkspaceError::Database(cause) => super::failure::is_retryable_error(cause),
            _ => false,
        }
    }
}

/// Runs `op`, retrying a retryable error at most three times, each time on the fresh
/// transaction `op` opens for itself. The purge callers run one asset per transaction, so a
/// deadlock, a serialization failure or a lock timeout (`40P01`, `40001`, `55P03`) clears here.
pub async fn retry_retryable<T, E, F, Fut>(mut op: F) -> Result<T, E>
where
    E: IsRetryable,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    let mut retries = 0;
    loop {
        match op().await {
            Ok(value) => return Ok(value),
            Err(err) if retries < 3 && err.is_retryable() => retries += 1,
            Err(err) => return Err(err),
        }
    }
}

/// The quota rejection event: a stable `metric` field for the log pipeline, the org and the write.
fn quota_rejected(org_id: Uuid, operation: &str) {
    tracing::warn!(
        metric = "workspace_quota_rejected",
        %org_id,
        operation,
        "workspace storage quota rejected a write"
    );
}
