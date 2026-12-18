//! The store a room reads and writes (W4-3 PR B, plan items 11 to 13 and 16). The three methods
//! mirror `achilles_crdt::CrdtStore`, so a room never names PostgreSQL and its tests need no
//! database.

use achilles_crdt::{CompactOutcome, CrdtError, CrdtStore, DocState, UpdateAck};
use uuid::Uuid;

use crate::transport::BoxFuture;

/// The durable state of the rooms' assets.
pub trait RoomStore: Send + Sync {
    /// The state of `asset_id` at its current generation, in one consistent read.
    fn load_state(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
    ) -> BoxFuture<'_, Result<DocState, CrdtError>>;

    /// Appends `updates` at `expected_generation`. Returns once the commit succeeds.
    fn append_updates<'a>(
        &'a self,
        org_id: Uuid,
        asset_id: Uuid,
        expected_generation: i64,
        updates: &'a [&'a [u8]],
    ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>>;

    /// Compacts the asset's pending updates into a checkpoint snapshot.
    fn checkpoint(&self, asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>>;
}

impl RoomStore for CrdtStore {
    fn load_state(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
    ) -> BoxFuture<'_, Result<DocState, CrdtError>> {
        Box::pin(async move { CrdtStore::load_state(self, org_id, asset_id).await })
    }

    fn append_updates<'a>(
        &'a self,
        org_id: Uuid,
        asset_id: Uuid,
        expected_generation: i64,
        updates: &'a [&'a [u8]],
    ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
        Box::pin(async move {
            CrdtStore::append_updates(self, org_id, asset_id, expected_generation, updates).await
        })
    }

    fn checkpoint(&self, asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>> {
        Box::pin(async move { CrdtStore::checkpoint(self, asset_id).await })
    }
}
