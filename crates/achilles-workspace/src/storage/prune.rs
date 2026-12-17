//! Pruning expired upload reservations, with and without the caller's transaction.

use achilles_blobs::schedule_blob_reclaim;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::ledger::lock_row;
use crate::error::WorkspaceError;

/// What one prune freed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PruneOutcome {
    /// Bytes taken out of `reserved_bytes`.
    pub released_bytes: i64,
    /// The blobs for which `blob.reclaim` was scheduled.
    pub blob_ids: Vec<Uuid>,
}

/// Deletes the org's reservations whose `expires_at` has passed, returning each blob and its size.
/// The blob's `blobs.status` and `expires_at` decide whether it is reclaimed: a blob with no refs row
/// and no CRDT pin is reclaimed when it is `ready`, or when it is still `pending` past its own
/// `expires_at` (an upload that never finished).
const PRUNE_SQL: &str = "\
    WITH pruned AS ( \
        DELETE FROM workspace_upload_reservations \
        WHERE org_id = $1 AND expires_at <= now() \
        RETURNING blob_id, size_bytes \
    ) \
    SELECT p.blob_id, p.size_bytes, COALESCE( \
        NOT EXISTS (SELECT 1 FROM workspace_blob_refs r WHERE r.org_id = $1 AND r.blob_id = p.blob_id) \
        AND NOT EXISTS (SELECT 1 FROM crdt_snapshot_blob_pins c WHERE c.org_id = $1 AND c.blob_id = p.blob_id) \
        AND (b.status = 'ready' OR (b.status = 'pending' AND b.expires_at <= now())), \
        false) AS reclaim \
    FROM pruned p LEFT JOIN blobs b ON b.org_id = $1 AND b.id = p.blob_id";

/// Deletes the org's reservations whose `expires_at` has passed, lowers `reserved_bytes` by their
/// sum, and schedules `blob.reclaim` for each pruned blob that has no refs row and no CRDT pin. The
/// caller holds the org row `FOR UPDATE`.
pub async fn prune_expired(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<PruneOutcome, WorkspaceError> {
    let rows: Vec<(Uuid, i64, bool)> = sqlx::query_as(PRUNE_SQL)
        .bind(org_id)
        .fetch_all(&mut *conn)
        .await?;

    let released_bytes: i64 = rows.iter().map(|(_, size, _)| *size).sum();
    if released_bytes > 0 {
        sqlx::query(
            "UPDATE workspace_org_storage \
             SET reserved_bytes = reserved_bytes - $2, updated_at = now() \
             WHERE org_id = $1",
        )
        .bind(org_id)
        .bind(released_bytes)
        .execute(&mut *conn)
        .await?;
    }

    let mut blob_ids = Vec::new();
    for (blob_id, _, reclaim) in rows {
        if reclaim {
            schedule_blob_reclaim(conn, org_id, blob_id).await?;
            blob_ids.push(blob_id);
        }
    }
    Ok(PruneOutcome {
        released_bytes,
        blob_ids,
    })
}

/// [`prune_expired`] in its own short transaction that commits, so the result survives a rollback
/// of the caller's transaction. It locks the org row first, as every writer does. It runs inside a
/// request, so it opens a request transaction (`lock_timeout` applies).
pub async fn prune_expired_committed(
    pool: &PgPool,
    org_id: Uuid,
) -> Result<PruneOutcome, WorkspaceError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    lock_row(&mut tx, org_id).await?;
    let outcome = prune_expired(&mut tx, org_id).await?;
    tx.commit().await?;
    Ok(outcome)
}
