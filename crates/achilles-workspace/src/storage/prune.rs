//! Pruning expired upload reservations, with and without the caller's transaction.

use achilles_blobs::schedule_blob_reclaim;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::failure::invariant;
use super::ledger::{lock_row, subtract_reserved};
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
/// A reservation stays, however old, while its multipart upload is still running (the server may
/// have been down) or while a waiting or running import will read its blob. The blob's
/// `blobs.status` and `expires_at` decide whether it is reclaimed: a blob with no refs row and no
/// CRDT pin is reclaimed when it is `ready`, or when it is a single upload still `pending` past its
/// own `expires_at` (one that never finished).
const PRUNE_SQL: &str = "\
    WITH pruned AS ( \
        DELETE FROM workspace_upload_reservations v \
        WHERE v.org_id = $1 AND v.expires_at <= now() \
          AND NOT EXISTS (SELECT 1 FROM blob_multipart_uploads u \
                          WHERE u.org_id = v.org_id AND u.blob_id = v.blob_id \
                            AND u.state IN ('open', 'completing', 'verifying')) \
          AND NOT EXISTS (SELECT 1 FROM office_import_jobs j \
                          WHERE j.org_id = v.org_id AND j.active_source_blob_id = v.blob_id) \
        RETURNING v.blob_id, v.size_bytes \
    ) \
    SELECT p.blob_id, p.size_bytes, COALESCE( \
        NOT EXISTS (SELECT 1 FROM workspace_blob_refs r WHERE r.org_id = $1 AND r.blob_id = p.blob_id) \
        AND NOT EXISTS (SELECT 1 FROM crdt_snapshot_blob_pins c WHERE c.org_id = $1 AND c.blob_id = p.blob_id) \
        AND (b.status = 'ready' \
             OR (b.status = 'pending' AND b.upload_kind = 'single' AND b.expires_at <= now())), \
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

    let released_bytes = rows
        .iter()
        .try_fold(0_i64, |sum, (_, size, _)| sum.checked_add(*size))
        .ok_or_else(|| invariant("the released reservations overflow"))?;
    if released_bytes > 0 {
        subtract_reserved(conn, org_id, released_bytes).await?;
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
