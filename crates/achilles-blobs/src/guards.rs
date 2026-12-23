//! Upload guards: the workspace quota reservation hook, the post-verification scan hook, and the
//! shared `FOR SHARE` ready-blob lock later rows use before a domain table may reference a blob.
//! Both hooks default to no-ops, so existing behaviour is unchanged until W4-2c and W8 wire real
//! implementations in.

use std::time::Duration;

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::BlobError;
use crate::store::BoxFuture;

/// A ready blob locked `FOR SHARE` by [`lock_ready_blob`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadyBlob {
    pub id: Uuid,
    pub size_bytes: i64,
    pub content_type: String,
    pub detected_type: Option<String>,
    pub filename: String,
    pub sha256: Vec<u8>,
}

/// Locks the blob row `FOR SHARE` in the caller's transaction and returns it when it is `ready`.
///
/// A missing blob (or one in another organization) is `BlobError::NotFound`; a blob that is not
/// `ready` is `BlobError::Conflict`. The share lock makes a concurrent delete or status change
/// wait until the caller's transaction commits or rolls back, so a reference inserted after this
/// check cannot land on a blob that is being reclaimed.
pub async fn lock_ready_blob(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<ReadyBlob, BlobError> {
    let row = sqlx::query(
        "SELECT id, size, content_type, detected_type, filename, sha256, status \
         FROM blobs WHERE org_id = $1 AND id = $2 FOR SHARE",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Err(BlobError::NotFound);
    };
    let status: String = row.try_get("status")?;
    if status != "ready" {
        return Err(BlobError::Conflict);
    }
    Ok(ReadyBlob {
        id: row.try_get("id")?,
        size_bytes: row.try_get("size")?,
        content_type: row.try_get("content_type")?,
        detected_type: row.try_get("detected_type")?,
        filename: row.try_get("filename")?,
        sha256: row.try_get("sha256")?,
    })
}

/// Workspace storage quota reservations for `W4-2c` (Drive) and `W4-12m` (multipart).
///
/// Every method runs on the caller's connection inside the caller's transaction, and every
/// implementation must take locks in the canonical order
/// `workspace_org_storage -> workspace_upload_reservations -> blobs`.
///
/// - `reserve` records a pending upload against the organization quota for `ttl` and returns
///   `BlobError::StorageLimitReached` when the organization is full.
/// - `release` is idempotent: it drops the reservation for a blob. Callers release before
///   deleting the `blobs` row on the same connection, so an `ON DELETE CASCADE` from the row to
///   its reservation can never strand `reserved_bytes` when a release is skipped.
/// - `extend` touches only `workspace_upload_reservations.expires_at`, setting it to
///   `GREATEST(expires_at, now() + interval '1 hour')`, so an upload completing near its deadline
///   is not pruned before its owner can attach it.
/// - `has_reservation` only reports whether a reservation exists, without taking the org row
///   lock, so `blob.reclaim` can defer a reserved blob instead of locking the org row and holding
///   it across the S3 delete a release would precede.
pub trait BlobQuotaGuard: Send + Sync {
    /// Reserves `size_bytes` of the organization's quota for `blob_id` until `ttl` elapses.
    fn reserve<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
        ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>>;

    /// Drops any reservation for `blob_id`. Idempotent: releasing twice is not an error.
    fn release<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>>;

    /// Extends the reservation for `blob_id` to at least one hour from now.
    fn extend<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>>;

    /// Locks the organization storage row in the caller's transaction, creating it when absent.
    /// Ready-cancel takes it first, before `release` and the blob row, so a concurrent attach is
    /// judged under the same lock it takes. The default is a no-op for a guard that never reserves.
    fn lock_org_storage<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    /// Deletes what only permits fetching the blob, such as its registrations as a document
    /// image. `blob.reclaim` calls it under the blob row lock, just before it deletes the row; a
    /// reference that keeps the blob rolls this back with the delete. The default does nothing.
    fn drop_registrations<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    /// Whether `blob_id` still has a reservation, checked without locking the org row. The
    /// default is `false`: a guard that never reserves never defers a reclaim.
    fn has_reservation<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, BlobError>> {
        Box::pin(async { Ok(false) })
    }
}

/// The no-op [`BlobQuotaGuard`] used until a real quota implementation is wired in.
pub struct NoQuota;

impl BlobQuotaGuard for NoQuota {
    fn reserve<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn release<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn extend<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }
}

/// Post-verification scan hook. On single-PUT `complete` it runs after the copied object has been
/// verified and before the blob row becomes `ready`; an error fails the completion and the final
/// object is deleted.
pub trait BlobScanHook: Send + Sync {
    /// Scans the verified final object at `storage_key` before the blob turns `ready`.
    fn scan<'a>(
        &'a self,
        org_id: Uuid,
        blob_id: Uuid,
        storage_key: &'a str,
        detected_type: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), BlobError>>;
}

/// The no-op [`BlobScanHook`] used until a real scanner is wired in.
pub struct NoScan;

impl BlobScanHook for NoScan {
    fn scan<'a>(
        &'a self,
        _org_id: Uuid,
        _blob_id: Uuid,
        _storage_key: &'a str,
        _detected_type: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }
}
