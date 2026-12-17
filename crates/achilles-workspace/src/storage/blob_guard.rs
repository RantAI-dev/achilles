//! Reservations of Workspace quota for uploads: the blob guard `BlobService` calls, and the
//! releaser CRDT compaction calls when it pins a reserved blob. W4-2c slice A stub.

use std::time::Duration;

use achilles_blobs::{BlobError, BlobQuotaGuard, BoxFuture as BlobBoxFuture};
use achilles_core::workspace_hooks::{BoxFuture, StorageHookError, UploadReservationReleaser};
use sqlx::PgConnection;
use uuid::Uuid;

use super::Contributors;

/// The Postgres `BlobQuotaGuard`: reserves against `workspace_org_storage` and
/// `workspace_upload_reservations`.
pub struct PgBlobQuotaGuard;

impl PgBlobQuotaGuard {
    /// A guard that refuses a reservation when the org's used bytes plus the new blob exceed
    /// `limit_bytes`.
    #[must_use]
    pub fn new(_limit_bytes: u64, _contributors: Contributors) -> Self {
        unimplemented!("W4-2c slice A")
    }
}

impl BlobQuotaGuard for PgBlobQuotaGuard {
    fn reserve<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        unimplemented!("W4-2c slice A")
    }

    fn release<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        unimplemented!("W4-2c slice A")
    }

    fn extend<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        unimplemented!("W4-2c slice A")
    }
}

/// The Postgres `UploadReservationReleaser`: drops the reservations of blobs a compaction pins.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgUploadReservationReleaser;

impl UploadReservationReleaser<PgConnection> for PgUploadReservationReleaser {
    fn release_pinned<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        unimplemented!("W4-2c slice A")
    }
}
