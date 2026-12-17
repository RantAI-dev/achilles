//! Spawning and joining background workers for meeting recordings, and the Workspace storage
//! reconcile that runs beside them.

use std::sync::Arc;

use achilles_blobs::{
    BlobService, EGRESS_GC_INTERVAL, EXPORT_GC_INTERVAL, EgressGcDeps, ExportGcDeps, ObjectStore,
    run_egress_gc_loop, run_export_gc_loop,
};
use achilles_meetings::{
    EgressPlane, RecordingHashDeps, RecordingReconcileDeps, RecordingWakes,
    run_recording_hash_worker, run_recording_reconcile,
};
use achilles_workspace::storage::{
    STORAGE_RECONCILE_FIRST_DELAY, STORAGE_RECONCILE_INTERVAL, run_storage_reconcile_loop,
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
    export_gc: Option<JoinHandle<()>>,
    storage_reconcile: JoinHandle<()>,
}

impl RecordingWorkers {
    /// Spawns each worker whose required subsystem is configured:
    /// - `run_recording_reconcile` whenever a media/egress plane is configured (even with the flag off);
    /// - `run_recording_hash_worker`, `run_egress_gc_loop` and `run_export_gc_loop` whenever
    ///   S3 is configured.
    /// - `run_storage_reconcile_loop` always: the Workspace storage ledger needs no object storage.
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

        let egress_gc = blob_store.clone().map(|store| {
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

        let export_gc = blob_store.map(|store| {
            let deps = ExportGcDeps { store };
            tokio::spawn(run_export_gc_loop(
                deps,
                EXPORT_GC_INTERVAL,
                shutdown_tx.subscribe(),
            ))
        });

        let storage_reconcile = tokio::spawn(run_storage_reconcile_loop(
            pool.clone(),
            STORAGE_RECONCILE_FIRST_DELAY,
            STORAGE_RECONCILE_INTERVAL,
            shutdown_tx.subscribe(),
        ));

        Self {
            reconcile,
            hash_worker,
            egress_gc,
            export_gc,
            storage_reconcile,
        }
    }

    /// Awaits all spawned workers during server shutdown.
    pub(crate) async fn join(self) {
        tokio::join!(
            join_opt("recording reconcile", self.reconcile),
            join_opt("recording hash worker", self.hash_worker),
            join_opt("egress gc", self.egress_gc),
            join_opt("export gc", self.export_gc),
            join_opt("storage reconcile", Some(self.storage_reconcile)),
        );
    }
}

/// Waits for one worker. A panic is logged by name, because nothing else reports a worker that
/// died before shutdown.
async fn join_opt(worker: &'static str, handle: Option<JoinHandle<()>>) {
    if let Some(handle) = handle
        && let Err(err) = handle.await
        && err.is_panic()
    {
        tracing::error!(worker, error = %err, "recording worker panicked");
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    use tracing::level_filters::LevelFilter;

    use super::join_opt;
    use crate::logging;

    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);

    impl Write for Sink {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn logged(sink: &Sink) -> String {
        String::from_utf8(sink.0.lock().unwrap().clone()).unwrap()
    }

    #[test]
    fn join_opt_logs_a_panicked_worker_by_name_and_a_finished_one_not_at_all() {
        let sink = Sink::default();
        let writer = sink.clone();
        let subscriber = logging::subscriber(LevelFilter::ERROR, move || writer.clone());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        tracing::subscriber::with_default(subscriber, || {
            runtime.block_on(async {
                join_opt("egress gc", Some(tokio::spawn(async {}))).await;
            });
            assert_eq!(logged(&sink), "", "a finished worker logs nothing");

            runtime.block_on(async {
                let panicked = tokio::spawn(async { panic!("worker exploded") });
                join_opt("recording hash worker", Some(panicked)).await;
            });
        });

        let text = logged(&sink);
        assert_eq!(text.lines().count(), 1, "one line for one panic: {text}");
        let parsed: serde_json::Value = serde_json::from_str(text.trim_end()).unwrap();
        assert_eq!(parsed["level"], "error");
        assert_eq!(parsed["msg"], "recording worker panicked");
        assert_eq!(parsed["worker"], "recording hash worker");
        assert!(
            parsed["error"]
                .as_str()
                .is_some_and(|error| error.contains("worker exploded")),
            "{text}"
        );
    }
}
