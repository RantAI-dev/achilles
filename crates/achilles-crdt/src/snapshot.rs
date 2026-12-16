//! The snapshot store: the only code that reads or writes snapshot bytes. PostgreSQL holds the
//! `pg` backend. The `s3` backend is unavailable until the tiering row wires an S3 store. The
//! bodies land in slice A.
#![expect(clippy::todo, unused_variables, reason = "bodies land in slice A")]

use achilles_core::meetings::BoxFuture;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CrdtError;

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
        todo!()
    }

    fn get<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        meta: &'a SnapshotMeta,
    ) -> BoxFuture<'a, Result<Vec<u8>, CrdtError>> {
        todo!()
    }
}
