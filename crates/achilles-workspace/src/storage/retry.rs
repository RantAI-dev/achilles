//! Retrying a Workspace write once after a prune frees quota. W4-2c slice A stub.

use std::future::Future;

use achilles_blobs::BlobError;
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::WorkspaceError;

/// Whether an error is the organization's storage limit, the one error a prune can cure.
pub trait IsStorageLimit {
    fn is_storage_limit(&self) -> bool;
}

impl IsStorageLimit for BlobError {
    fn is_storage_limit(&self) -> bool {
        unimplemented!("W4-2c slice A")
    }
}

impl IsStorageLimit for WorkspaceError {
    fn is_storage_limit(&self) -> bool {
        unimplemented!("W4-2c slice A")
    }
}

/// Runs `op`. When its error is the storage limit, prunes the org in a committed transaction and
/// runs `op` once more if that freed bytes; otherwise returns the first error. Each rejection emits
/// the `workspace_quota_rejected` tracing event with the org and `operation`.
pub async fn retry_after_prune<T, E, F, Fut>(
    _pool: &PgPool,
    _org_id: Uuid,
    _operation: &'static str,
    _op: F,
) -> Result<T, E>
where
    E: IsStorageLimit + From<WorkspaceError>,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    unimplemented!("W4-2c slice A")
}
