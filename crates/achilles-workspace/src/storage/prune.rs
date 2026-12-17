//! Pruning expired upload reservations, with and without the caller's transaction. W4-2c slice A stub.

use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::error::WorkspaceError;

/// What one prune freed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PruneOutcome {
    /// Bytes taken out of `reserved_bytes`.
    pub released_bytes: i64,
    /// The blobs for which `blob.reclaim` was scheduled.
    pub blob_ids: Vec<Uuid>,
}

/// Deletes the org's reservations whose `expires_at` has passed, lowers `reserved_bytes` by their
/// sum, and schedules `blob.reclaim` for each pruned blob that has no refs row and no CRDT pin. The
/// caller holds the org row `FOR UPDATE`.
pub async fn prune_expired(
    _conn: &mut PgConnection,
    _org_id: Uuid,
) -> Result<PruneOutcome, WorkspaceError> {
    unimplemented!("W4-2c slice A")
}

/// [`prune_expired`] in its own short transaction that commits, so the result survives a rollback
/// of the caller's transaction.
pub async fn prune_expired_committed(
    _pool: &PgPool,
    _org_id: Uuid,
) -> Result<PruneOutcome, WorkspaceError> {
    unimplemented!("W4-2c slice A")
}
