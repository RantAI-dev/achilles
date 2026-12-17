//! Reservations of Workspace quota for uploads: the blob guard `BlobService` calls, and the
//! releaser CRDT compaction calls when it pins a reserved blob.
//!
//! Both take the org row only when they change a reservation. `release` and `release_pinned` check
//! for a reservation with a plain `EXISTS` first, so a blob that was never reserved (a Chat or Room
//! upload, or text-only compaction) takes no lock on `workspace_org_storage`.

use std::time::Duration;

use achilles_blobs::{BlobError, BlobQuotaGuard, BoxFuture as BlobBoxFuture};
use achilles_core::workspace_hooks::{BoxFuture, StorageHookError, UploadReservationReleaser};
use sqlx::PgConnection;
use uuid::Uuid;

use super::Contributors;
use super::failure::{hook_failure, invariant};
use super::ledger::{lock_row, used_total};

/// The Postgres `BlobQuotaGuard`: reserves against `workspace_org_storage` and
/// `workspace_upload_reservations`.
pub struct PgBlobQuotaGuard {
    limit_bytes: u64,
    contributors: Contributors,
}

impl PgBlobQuotaGuard {
    /// A guard that refuses a reservation when the org's used bytes plus the new blob exceed
    /// `limit_bytes`.
    #[must_use]
    pub fn new(limit_bytes: u64, contributors: Contributors) -> Self {
        Self {
            limit_bytes,
            contributors,
        }
    }
}

/// A blob-side failure: a database or hook error, logged with its cause and never shown to a client.
fn internal(err: impl std::fmt::Display) -> BlobError {
    BlobError::Internal(err.to_string())
}

impl BlobQuotaGuard for PgBlobQuotaGuard {
    fn reserve<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
        ttl: Duration,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            let size = u64::try_from(size_bytes).map_err(|_| internal("a negative blob size"))?;
            let storage = lock_row(conn, org_id).await.map_err(internal)?;
            let used = used_total(conn, org_id, &storage, &self.contributors)
                .await
                .map_err(internal)?;
            let within_limit = used
                .checked_add(size)
                .is_some_and(|total| total <= self.limit_bytes);
            if !within_limit {
                return Err(BlobError::StorageLimitReached);
            }

            sqlx::query(
                "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
                 VALUES ($1, $2, $3, now() + $4 * interval '1 second')",
            )
            .bind(org_id)
            .bind(blob_id)
            .bind(size_bytes)
            .bind(ttl.as_secs_f64())
            .execute(&mut *conn)
            .await
            .map_err(internal)?;
            sqlx::query(
                "UPDATE workspace_org_storage \
                 SET reserved_bytes = reserved_bytes + $2, updated_at = now() \
                 WHERE org_id = $1",
            )
            .bind(org_id)
            .bind(size_bytes)
            .execute(&mut *conn)
            .await
            .map_err(internal)?;
            Ok(())
        })
    }

    fn release<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            let reserved: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM workspace_upload_reservations \
                 WHERE org_id = $1 AND blob_id = $2)",
            )
            .bind(org_id)
            .bind(blob_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(internal)?;
            if !reserved {
                return Ok(());
            }

            lock_row(conn, org_id).await.map_err(internal)?;
            let released: Option<i64> = sqlx::query_scalar(
                "DELETE FROM workspace_upload_reservations \
                 WHERE org_id = $1 AND blob_id = $2 RETURNING size_bytes",
            )
            .bind(org_id)
            .bind(blob_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(internal)?;
            if let Some(size) = released {
                subtract_reserved(conn, org_id, size)
                    .await
                    .map_err(internal)?;
            }
            Ok(())
        })
    }

    fn extend<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            sqlx::query(
                "UPDATE workspace_upload_reservations \
                 SET expires_at = GREATEST(expires_at, now() + interval '1 hour'), updated_at = now() \
                 WHERE org_id = $1 AND blob_id = $2",
            )
            .bind(org_id)
            .bind(blob_id)
            .execute(&mut *conn)
            .await
            .map_err(internal)?;
            Ok(())
        })
    }

    fn has_reservation<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BlobBoxFuture<'a, Result<bool, BlobError>> {
        Box::pin(async move {
            let reserved: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM workspace_upload_reservations \
                 WHERE org_id = $1 AND blob_id = $2)",
            )
            .bind(org_id)
            .bind(blob_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(internal)?;
            Ok(reserved)
        })
    }
}

/// The Postgres `UploadReservationReleaser`: drops the reservations of blobs a compaction pins.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgUploadReservationReleaser;

impl UploadReservationReleaser<PgConnection> for PgUploadReservationReleaser {
    fn release_pinned<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        Box::pin(async move {
            let reserved: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM workspace_upload_reservations \
                 WHERE org_id = $1 AND blob_id = ANY($2))",
            )
            .bind(org_id)
            .bind(blob_ids.to_vec())
            .fetch_one(&mut *conn)
            .await
            .map_err(hook_failure)?;
            if !reserved {
                return Ok(0);
            }

            lock_row(conn, org_id).await.map_err(hook_failure)?;
            let sizes: Vec<i64> = sqlx::query_scalar(
                "DELETE FROM workspace_upload_reservations \
                 WHERE org_id = $1 AND blob_id = ANY($2) RETURNING size_bytes",
            )
            .bind(org_id)
            .bind(blob_ids.to_vec())
            .fetch_all(&mut *conn)
            .await
            .map_err(hook_failure)?;
            let total = sizes
                .iter()
                .try_fold(0_i64, |sum, size| sum.checked_add(*size))
                .ok_or_else(|| invariant("the released reservations overflow"))?;
            if total > 0 {
                subtract_reserved(conn, org_id, total)
                    .await
                    .map_err(hook_failure)?;
            }
            u64::try_from(total).map_err(|_| invariant("a released total is negative"))
        })
    }
}

/// Lowers `reserved_bytes` by `size`. The caller holds the org row.
async fn subtract_reserved(
    conn: &mut PgConnection,
    org_id: Uuid,
    size: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE workspace_org_storage \
         SET reserved_bytes = reserved_bytes - $2, updated_at = now() \
         WHERE org_id = $1",
    )
    .bind(org_id)
    .bind(size)
    .execute(&mut *conn)
    .await?;
    Ok(())
}
