//! The store: the entry point for appends and reads, and from PR B for compaction. The builders are
//! real. The append and read bodies land in slice A.
#![expect(
    clippy::todo,
    unused_variables,
    dead_code,
    reason = "bodies land in slice A"
)]

use std::collections::HashMap;
use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{NoopUploadReservationReleaser, UploadReservationReleaser};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::config::CrdtConfig;
use crate::error::CrdtError;
use crate::extract::CompactionExtractor;
use crate::snapshot::{PgSnapshotStore, SnapshotStore};
use crate::state::{DocState, UpdateAck};

/// Appends Yjs updates to an asset's head and reads its state back. Snapshot bytes go through the
/// [`SnapshotStore`], compaction through the registered extractors.
pub struct CrdtStore {
    pool: PgPool,
    snapshots: Arc<dyn SnapshotStore>,
    extractors: HashMap<AssetKind, Arc<dyn CompactionExtractor>>,
    releaser: Arc<dyn UploadReservationReleaser<PgConnection>>,
    config: CrdtConfig,
    outbox_wake: Option<Arc<Notify>>,
}

impl CrdtStore {
    /// A store on `pool` with the PostgreSQL snapshot store, no extractors, the no-op upload
    /// reservation releaser, the default config and no outbox wake.
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            snapshots: Arc::new(PgSnapshotStore),
            extractors: HashMap::new(),
            releaser: Arc::new(NoopUploadReservationReleaser),
            config: CrdtConfig::default(),
            outbox_wake: None,
        }
    }

    /// Replaces the config.
    pub fn with_config(mut self, config: CrdtConfig) -> Self {
        self.config = config;
        self
    }

    /// Replaces the snapshot store.
    pub fn with_snapshot_store(mut self, store: Arc<dyn SnapshotStore>) -> Self {
        self.snapshots = store;
        self
    }

    /// Registers the extractor for its kind. A second one for the same kind replaces the first.
    pub fn with_extractor(mut self, extractor: Arc<dyn CompactionExtractor>) -> Self {
        self.extractors.insert(extractor.kind(), extractor);
        self
    }

    /// Replaces the releaser that clears upload reservations of blobs a compaction pins.
    pub fn with_reservation_releaser(
        mut self,
        releaser: Arc<dyn UploadReservationReleaser<PgConnection>>,
    ) -> Self {
        self.releaser = releaser;
        self
    }

    /// Wakes the outbox dispatcher after a compaction commits.
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    /// Appends `updates` to the head of `asset_id` at `expected_generation`, in one transaction.
    /// Returns the seqs the batch took once the commit succeeds.
    pub async fn append_updates(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
        expected_generation: i64,
        updates: &[&[u8]],
    ) -> Result<UpdateAck, CrdtError> {
        todo!()
    }

    /// Reads the state of `asset_id` in one consistent snapshot: the current snapshot and every
    /// update after it.
    pub async fn load_state(&self, org_id: Uuid, asset_id: Uuid) -> Result<DocState, CrdtError> {
        todo!()
    }
}
