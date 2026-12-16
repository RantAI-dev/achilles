//! The snapshot store: the only code that reads or writes snapshot bytes. PostgreSQL holds the
//! `pg` backend. The `s3` backend is unavailable until the tiering row wires an S3 store.

use achilles_core::meetings::BoxFuture;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::codec;
use crate::error::CrdtError;

const INSERT_PAYLOAD_SQL: &str = "INSERT INTO crdt_snapshot_payloads \
     (id, org_id, asset_id, snapshot_id, payload) VALUES ($1, $2, $3, $4, $5)";

const SELECT_PAYLOAD_SQL: &str =
    "SELECT payload FROM crdt_snapshot_payloads WHERE org_id = $1 AND snapshot_id = $2";

const SNAPSHOT_META_SQL: &str = "SELECT asset_id, size_bytes, sha256, storage_backend, storage_key \
     FROM crdt_snapshots WHERE org_id = $1 AND id = $2";

/// One row of `SNAPSHOT_META_SQL`: asset id, size, digest, backend and storage key.
type MetaRow = (Uuid, i64, Vec<u8>, String, Option<String>);

/// Where a snapshot's bytes live.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageBackend {
    /// `crdt_snapshot_payloads` in PostgreSQL.
    Pg,
    /// An object store, under the snapshot's storage key.
    S3,
}

/// The metadata a snapshot store needs to find, check and write the bytes of one snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotMeta {
    pub id: Uuid,
    pub org_id: Uuid,
    pub asset_id: Uuid,
    /// The stored (compressed) length in bytes.
    pub size_bytes: i64,
    /// SHA-256 of the stored (compressed) bytes.
    pub sha256: [u8; 32],
    pub storage_backend: StorageBackend,
    pub storage_key: Option<String>,
}

/// Reads and writes the stored bytes of snapshots. Runs on the caller's connection, inside the
/// caller's transaction.
pub trait SnapshotStore: Send + Sync {
    /// Stores `bytes` for the snapshot `meta` describes.
    fn put<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        meta: &'a SnapshotMeta,
        bytes: &'a [u8],
    ) -> BoxFuture<'a, Result<(), CrdtError>>;

    /// Returns the stored bytes of `meta`, checked against its size and SHA-256.
    fn get<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        meta: &'a SnapshotMeta,
    ) -> BoxFuture<'a, Result<Vec<u8>, CrdtError>>;
}

/// The PostgreSQL snapshot store, over `crdt_snapshot_payloads`.
#[derive(Debug, Clone, Copy, Default)]
pub struct PgSnapshotStore;

impl SnapshotStore for PgSnapshotStore {
    fn put<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        meta: &'a SnapshotMeta,
        bytes: &'a [u8],
    ) -> BoxFuture<'a, Result<(), CrdtError>> {
        Box::pin(async move {
            if meta.storage_backend != StorageBackend::Pg {
                return Err(CrdtError::SnapshotUnavailable);
            }
            // Refuse bytes that disagree with their metadata, so a bad write never becomes a
            // stored payload that every later read reports as corrupt.
            codec::check_stored(bytes, meta.size_bytes, &meta.sha256)?;
            sqlx::query(INSERT_PAYLOAD_SQL)
                .bind(Uuid::now_v7())
                .bind(meta.org_id)
                .bind(meta.asset_id)
                .bind(meta.id)
                .bind(bytes)
                .execute(conn)
                .await?;
            Ok(())
        })
    }

    fn get<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        meta: &'a SnapshotMeta,
    ) -> BoxFuture<'a, Result<Vec<u8>, CrdtError>> {
        Box::pin(async move {
            if meta.storage_backend != StorageBackend::Pg {
                return Err(CrdtError::SnapshotUnavailable);
            }
            let payload: Option<Vec<u8>> = sqlx::query_scalar(SELECT_PAYLOAD_SQL)
                .bind(meta.org_id)
                .bind(meta.id)
                .fetch_optional(conn)
                .await?;
            let bytes = payload.ok_or(CrdtError::SnapshotUnavailable)?;
            codec::check_stored(&bytes, meta.size_bytes, &meta.sha256)?;
            Ok(bytes)
        })
    }
}

/// Loads the metadata of one snapshot of `org_id`, for the store to read its bytes. A missing row
/// is `SnapshotUnavailable`, because the head that names it has a foreign key to it.
pub(crate) async fn snapshot_meta(
    conn: &mut PgConnection,
    org_id: Uuid,
    snapshot_id: Uuid,
) -> Result<SnapshotMeta, CrdtError> {
    let row: Option<MetaRow> = sqlx::query_as(SNAPSHOT_META_SQL)
        .bind(org_id)
        .bind(snapshot_id)
        .fetch_optional(conn)
        .await?;
    let (asset_id, size_bytes, sha, backend, storage_key) =
        row.ok_or(CrdtError::SnapshotUnavailable)?;
    let sha256 = <[u8; 32]>::try_from(sha.as_slice()).map_err(|_| CrdtError::SnapshotCorrupt)?;
    let storage_backend = match backend.as_str() {
        "pg" => StorageBackend::Pg,
        "s3" => StorageBackend::S3,
        _ => return Err(CrdtError::SnapshotCorrupt),
    };
    Ok(SnapshotMeta {
        id: snapshot_id,
        org_id,
        asset_id,
        size_bytes,
        sha256,
        storage_backend,
        storage_key,
    })
}
