//! The first content of an asset that a program made, such as an import: the given update as one
//! working snapshot, the head at seq zero and the `asset.content_updated` row, as the copy of a
//! duplicate gets them.

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::INITIAL_GENERATION;
use crate::codec;
use crate::compact::merge::{compress, encode, replay};
use crate::compact::pins;
use crate::compact::steps::{ContentUpdated, insert_content_updated, insert_snapshot};
use crate::duplicate::insert_head;
use crate::error::CrdtError;
use crate::snapshot::{SnapshotMeta, StorageBackend};
use crate::store::CrdtStore;

/// The stored form of a first snapshot, made outside any transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedSnapshot {
    stored: Vec<u8>,
    sha256: [u8; 32],
}

impl CrdtStore {
    /// Applies `update` to an empty document and packs the state it gives. Processor work only,
    /// so a caller on the async runtime runs it on a blocking thread.
    ///
    /// # Errors
    ///
    /// [`CrdtError::InvalidUpdate`] or [`CrdtError::PendingStructs`] for bytes that are not one
    /// whole document, [`CrdtError::SnapshotTooLarge`] for a state over `max_bytes`.
    pub fn pack_seed(&self, update: &[u8], max_bytes: usize) -> Result<SeedSnapshot, CrdtError> {
        if update.len() > max_bytes {
            return Err(CrdtError::SnapshotTooLarge);
        }
        let document = replay(None, &[update])?;
        let stored = compress(&encode(&document, max_bytes)?, self.config.zstd_level)?;
        Ok(SeedSnapshot {
            sha256: codec::digest(&stored),
            stored,
        })
    }

    /// Writes `seed` as the content of an asset that the caller's transaction has just created.
    /// The caller holds the organization `FOR KEY SHARE`, and wakes the outbox after its commit.
    ///
    /// `pictures` are the ready blobs the content shows. The snapshot pins them, which releases
    /// their upload reservations.
    ///
    /// # Errors
    ///
    /// [`CrdtError::BlobUnavailable`] when one of `pictures` is not there to be pinned.
    pub async fn insert_seed(
        &self,
        conn: &mut PgConnection,
        org_id: Uuid,
        asset_id: Uuid,
        kind: AssetKind,
        seed: &SeedSnapshot,
        pictures: &[Uuid],
    ) -> Result<(), CrdtError> {
        let snapshot = SnapshotMeta {
            id: Uuid::now_v7(),
            org_id,
            asset_id,
            size_bytes: i64::try_from(seed.stored.len())
                .map_err(|_| CrdtError::SnapshotTooLarge)?,
            sha256: seed.sha256,
            storage_backend: StorageBackend::Pg,
            storage_key: None,
        };
        insert_snapshot(
            conn,
            self.snapshots.as_ref(),
            &snapshot,
            "working",
            INITIAL_GENERATION,
            0,
            &seed.stored,
        )
        .await?;
        // The head is new in this transaction, so writing it after a storage row the caller holds
        // makes nobody wait.
        insert_head(conn, org_id, asset_id, 0, (0, 0), Some(snapshot.id)).await?;
        let shown: BTreeSet<Uuid> = pictures.iter().copied().collect();
        let ready = pins::classify(conn, org_id, &shown).await?.ready;
        let releaser = self.releaser.as_ref();
        let pinned =
            pins::release_and_pin(conn, releaser, org_id, asset_id, snapshot.id, &ready).await?;
        if pinned.len() != shown.len() {
            return Err(CrdtError::BlobUnavailable);
        }
        insert_content_updated(
            conn,
            &ContentUpdated {
                org_id,
                asset_id,
                asset_kind: kind,
                generation: INITIAL_GENERATION,
                snapshot_id: snapshot.id,
                compacted_seq: 0,
                reason: "import",
            },
        )
        .await
    }
}
