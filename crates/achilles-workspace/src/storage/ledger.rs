//! The org row of `workspace_org_storage`, the used-bytes sum, and the per-blob reference ledger
//! `workspace_blob_refs`. W4-2c slice A stub.

use std::sync::Arc;

use achilles_core::workspace_hooks::StorageQuotaContributor;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::WorkspaceError;

/// The three byte counters of one org's `workspace_org_storage` row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OrgStorage {
    pub active_blob_bytes: i64,
    pub trashed_blob_bytes: i64,
    pub reserved_bytes: i64,
}

/// Creates the org's row when absent (`INSERT ... ON CONFLICT (org_id) DO NOTHING`), then locks it
/// `FOR UPDATE` and returns its counters.
pub async fn lock_org_storage(
    _conn: &mut PgConnection,
    _org_id: Uuid,
) -> Result<OrgStorage, WorkspaceError> {
    unimplemented!("W4-2c slice A")
}

/// `active + trashed + reserved` plus each contributor's bytes. Takes no row lock.
pub async fn used_bytes(
    _conn: &mut PgConnection,
    _org_id: Uuid,
    _storage: &OrgStorage,
    _contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<u64, WorkspaceError> {
    unimplemented!("W4-2c slice A")
}

/// Moves one blob's references by `live_delta` and `trashed_delta` and keeps the partition: a blob
/// with live references counts in `active_blob_bytes`; a blob with only trashed references counts in
/// `trashed_blob_bytes`; a blob with none is deleted from the ledger and gets `blob.reclaim`. The
/// caller holds the org row `FOR UPDATE`. Returns the bytes newly added to `active_blob_bytes`.
pub async fn apply_ref_delta(
    _conn: &mut PgConnection,
    _org_id: Uuid,
    _blob_id: Uuid,
    _size_bytes: i64,
    _live_delta: i32,
    _trashed_delta: i32,
) -> Result<i64, WorkspaceError> {
    unimplemented!("W4-2c slice A")
}
