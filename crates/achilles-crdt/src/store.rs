//! The store: the entry point for appends and reads, and from PR B for compaction. The append path
//! is in `append.rs`, the read path in `read.rs`.
use std::collections::HashMap;
use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{NoopUploadReservationReleaser, UploadReservationReleaser};
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::Notify;

use crate::config::CrdtConfig;
use crate::extract::CompactionExtractor;
use crate::handler::BoxFuture;
use crate::snapshot::{PgSnapshotStore, SnapshotStore};

/// Replaces the commit of a restore, so a test can lose its reply while the transaction settles.
#[doc(hidden)]
pub type CommitSeam = Arc<
    dyn Fn(Transaction<'static, Postgres>) -> BoxFuture<'static, Result<(), sqlx::Error>>
        + Send
        + Sync,
>;

/// Appends Yjs updates to an asset's head and reads its state back. Snapshot bytes go through the
/// [`SnapshotStore`], compaction through the registered extractors.
pub struct CrdtStore {
    pub(crate) pool: PgPool,
    pub(crate) snapshots: Arc<dyn SnapshotStore>,
    pub(crate) extractors: HashMap<AssetKind, Arc<dyn CompactionExtractor>>,
    pub(crate) releaser: Arc<dyn UploadReservationReleaser<PgConnection>>,
    pub(crate) config: CrdtConfig,
    pub(crate) outbox_wake: Option<Arc<Notify>>,
    pub(crate) commit_seam: Option<CommitSeam>,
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
            commit_seam: None,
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

    /// Installs the commit seam of the commit-outcome tests. Production wiring never sets it.
    #[doc(hidden)]
    pub fn with_commit_seam_for_test(mut self, seam: CommitSeam) -> Self {
        self.commit_seam = Some(seam);
        self
    }
}
