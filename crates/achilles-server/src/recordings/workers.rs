//! Spawning and joining background workers for meeting recordings.

use std::sync::Arc;

use achilles_blobs::{
    BlobService, EGRESS_GC_INTERVAL, EgressGcDeps, ObjectStore, run_egress_gc_loop,
};
use achilles_meetings::{
    EgressPlane, RecordingHashDeps, RecordingReconcileDeps, RecordingWakes,
    run_recording_hash_worker, run_recording_reconcile,
};
use sqlx::PgPool;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::{BlobServiceRecordingStore, PgActiveEgressKeys};

/// Join handles for the recording background workers started by `serve::run`.
pub(crate) struct RecordingWorkers {
    reconcile: Option<JoinHandle<()>>,
    hash_worker: Option<JoinHandle<()>>,
    egress_gc: Option<JoinHandle<()>>,
}

impl RecordingWorkers {
    /// Spawns each worker whose required subsystem is configured:
    /// - `run_recording_reconcile` whenever a media/egress plane is configured (even with the flag off);
    /// - `run_recording_hash_worker` and `run_egress_gc_loop` whenever S3 is configured.
    pub(crate) fn spawn(
        pool: &PgPool,
        egress: Option<Arc<dyn EgressPlane>>,
        blobs: Option<Arc<BlobService>>,
        blob_store: Option<Arc<dyn ObjectStore>>,
        egress_enabled: bool,
        wakes: &RecordingWakes,
        shutdown_tx: &watch::Sender<bool>,
    ) -> Self {
        let reconcile = egress.map(|egress| {
            let deps = RecordingReconcileDeps {
                pool: pool.clone(),
                egress,
                enabled: egress_enabled,
                wakes: wakes.clone(),
            };
            tokio::spawn(run_recording_reconcile(deps, shutdown_tx.subscribe()))
        });

        let hash_worker = blobs.map(|blobs| {
            let deps = RecordingHashDeps {
                pool: pool.clone(),
                store: Arc::new(BlobServiceRecordingStore::new(blobs)),
                wake: Arc::clone(&wakes.hash),
                outbox_wake: wakes.outbox.clone(),
            };
            tokio::spawn(run_recording_hash_worker(deps, shutdown_tx.subscribe()))
        });

        let egress_gc = blob_store.map(|store| {
            let deps = EgressGcDeps {
                pool: pool.clone(),
                store,
                active_keys: Arc::new(PgActiveEgressKeys::new()),
            };
            tokio::spawn(run_egress_gc_loop(
                deps,
                EGRESS_GC_INTERVAL,
                shutdown_tx.subscribe(),
            ))
        });

        Self {
            reconcile,
            hash_worker,
            egress_gc,
        }
    }

    /// Awaits all spawned workers during server shutdown.
    pub(crate) async fn join(self) {
        tokio::join!(
            join_opt(self.reconcile),
            join_opt(self.hash_worker),
            join_opt(self.egress_gc),
        );
    }
}

async fn join_opt(handle: Option<JoinHandle<()>>) {
    if let Some(handle) = handle {
        let _ = handle.await;
    }
}
