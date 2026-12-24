//! Spawning and joining background workers for meeting recordings, and the Workspace storage
//! reconcile and blob clean-up that run beside them.

use std::sync::Arc;

use achilles_blobs::{
    BlobCleanupDeps, BlobService, EGRESS_GC_INTERVAL, EXPORT_GC_INTERVAL, EgressGcDeps,
    ExportGcDeps, ORPHAN_DRAIN_INTERVAL, ObjectStore, PENDING_CLEANUP_INTERVAL,
    UNKNOWN_UPLOADS_SWEEP_INTERVAL, UPLOADS_SWEEP_INTERVAL, run_egress_gc_loop, run_export_gc_loop,
    run_multipart_verifier, run_orphan_drain_loop, run_pending_cleanup_loop,
    run_unknown_uploads_sweep_loop, run_uploads_sweep_loop,
};
use achilles_meetings::{
    EgressPlane, RecordingHashDeps, RecordingPurgeDeps, RecordingReconcileDeps, RecordingWakes,
    run_recording_hash_worker, run_recording_purge, run_recording_reconcile,
    run_rust_recording_reconcile,
};
use achilles_workspace::storage::{
    PgBlobQuotaGuard, STORAGE_RECONCILE_FIRST_DELAY, STORAGE_RECONCILE_INTERVAL,
    run_storage_reconcile_loop,
};
use sqlx::PgPool;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::{BlobServiceRecordingStore, ObjectStoreRecordingPurgeStore, PgActiveEgressKeys};

/// Join handles for the recording background workers started by `serve::run`.
pub(crate) struct RecordingWorkers {
    reconcile: Option<JoinHandle<()>>,
    hash_worker: Option<JoinHandle<()>>,
    purge: Option<JoinHandle<()>>,
    egress_gc: Option<JoinHandle<()>>,
    export_gc: Option<JoinHandle<()>>,
    orphan_drain: Option<JoinHandle<()>>,
    pending_cleanup: Option<JoinHandle<()>>,
    uploads_sweep: Option<JoinHandle<()>>,
    multipart_verifier: Option<JoinHandle<()>>,
    unknown_uploads_sweep: Option<JoinHandle<()>>,
    storage_reconcile: JoinHandle<()>,
}

impl RecordingWorkers {
    /// Spawns each worker whose required subsystem is configured:
    /// - `run_recording_reconcile` whenever a media/egress plane is configured (even with the flag off);
    ///   see [`Self::cover_rust_recordings`] for a server without one.
    /// - `run_recording_hash_worker`, `run_recording_purge`, `run_multipart_verifier`,
    ///   `run_egress_gc_loop`, `run_export_gc_loop` and the four blob clean-up loops whenever S3
    ///   is configured.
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

        let multipart_verifier = blobs
            .clone()
            .map(|blobs| tokio::spawn(run_multipart_verifier(blobs, shutdown_tx.subscribe())));

        let hash_worker = blobs.map(|blobs| {
            let deps = RecordingHashDeps {
                pool: pool.clone(),
                store: Arc::new(BlobServiceRecordingStore::new(blobs)),
                wake: Arc::clone(&wakes.hash),
                outbox_wake: wakes.outbox.clone(),
            };
            tokio::spawn(run_recording_hash_worker(deps, shutdown_tx.subscribe()))
        });

        let purge = blob_store.clone().map(|store| {
            let deps = RecordingPurgeDeps {
                pool: pool.clone(),
                store: Arc::new(ObjectStoreRecordingPurgeStore::new(store)),
            };
            tokio::spawn(run_recording_purge(deps, shutdown_tx.subscribe()))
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

        let cleanup = blob_store.clone().map(|store| BlobCleanupDeps {
            pool: pool.clone(),
            store,
            // The clean-up only releases, which reads neither the limit nor the contributors.
            quota_guard: Arc::new(PgBlobQuotaGuard::new(
                u64::MAX,
                crate::storage_boot::quota_contributors(),
            )),
        });
        let orphan_drain = cleanup.clone().map(|deps| {
            tokio::spawn(run_orphan_drain_loop(
                deps,
                ORPHAN_DRAIN_INTERVAL,
                shutdown_tx.subscribe(),
            ))
        });
        let pending_cleanup = cleanup.clone().map(|deps| {
            tokio::spawn(run_pending_cleanup_loop(
                deps,
                PENDING_CLEANUP_INTERVAL,
                shutdown_tx.subscribe(),
            ))
        });
        let uploads_sweep = cleanup.clone().map(|deps| {
            tokio::spawn(run_uploads_sweep_loop(
                deps,
                UPLOADS_SWEEP_INTERVAL,
                shutdown_tx.subscribe(),
            ))
        });
        let unknown_uploads_sweep = cleanup.map(|deps| {
            tokio::spawn(run_unknown_uploads_sweep_loop(
                deps,
                UNKNOWN_UPLOADS_SWEEP_INTERVAL,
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
            purge,
            egress_gc,
            export_gc,
            orphan_drain,
            pending_cleanup,
            uploads_sweep,
            multipart_verifier,
            unknown_uploads_sweep,
            storage_reconcile,
        }
    }

    /// The `rust` recorder needs no Egress plane, so without one the comparing pass still runs,
    /// over its recordings only.
    pub(crate) fn cover_rust_recordings(
        mut self,
        pool: &PgPool,
        rust_recorder: bool,
        wakes: &RecordingWakes,
        shutdown_tx: &watch::Sender<bool>,
    ) -> Self {
        if rust_recorder && self.reconcile.is_none() {
            self.reconcile = Some(tokio::spawn(run_rust_recording_reconcile(
                pool.clone(),
                wakes.clone(),
                shutdown_tx.subscribe(),
            )));
        }
        self
    }

    /// Awaits all spawned workers during server shutdown.
    pub(crate) async fn join(self) {
        tokio::join!(
            join_opt("recording reconcile", self.reconcile),
            join_opt("recording hash worker", self.hash_worker),
            join_opt("recording purge", self.purge),
            join_opt("egress gc", self.egress_gc),
            join_opt("export gc", self.export_gc),
            join_opt("blob orphan drain", self.orphan_drain),
            join_opt("blob pending cleanup", self.pending_cleanup),
            join_opt("blob uploads sweep", self.uploads_sweep),
            join_opt("multipart verifier", self.multipart_verifier),
            join_opt("blob unknown uploads sweep", self.unknown_uploads_sweep),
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
    use std::time::Duration;

    use achilles_blobs::{ObjectStore, S3ObjectStore};
    use achilles_core::s3_config::S3Config;
    use sqlx::PgPool;
    use tokio::sync::watch;
    use tracing::level_filters::LevelFilter;

    use super::{RecordingWorkers, join_opt};
    use crate::logging;

    fn unused_store() -> Arc<dyn ObjectStore> {
        let config = S3Config {
            endpoint: "http://127.0.0.1:1".to_owned(),
            public_endpoint: "http://127.0.0.1:1".to_owned(),
            bucket: "unused".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "unused".to_owned(),
            secret_access_key: "unused".to_owned(),
            timeout: Duration::from_secs(1),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 1,
        };
        Arc::new(S3ObjectStore::new(&config).unwrap())
    }

    #[tokio::test]
    async fn blob_cleanup_runs_only_with_object_storage_and_stops_on_shutdown() {
        // Nothing listens on the port: the workers are told to stop before they run a pass.
        let pool = PgPool::connect_lazy("postgres://u:p@127.0.0.1:1/db").unwrap();
        for store in [None, Some(unused_store())] {
            let configured = store.is_some();
            let (shutdown_tx, _) = watch::channel(false);
            let workers = RecordingWorkers::spawn(
                &pool,
                None,
                None,
                store,
                false,
                &achilles_meetings::RecordingWakes::new(None),
                &shutdown_tx,
            );
            assert_eq!(
                [
                    workers.purge.is_some(),
                    workers.orphan_drain.is_some(),
                    workers.pending_cleanup.is_some(),
                    workers.uploads_sweep.is_some(),
                    workers.unknown_uploads_sweep.is_some(),
                ],
                [configured; 5]
            );
            shutdown_tx.send(true).unwrap();
            tokio::time::timeout(Duration::from_secs(5), workers.join())
                .await
                .expect("every worker stops on shutdown");
        }
    }

    #[tokio::test]
    async fn without_a_plane_the_comparing_pass_runs_only_for_the_rust_recorder() {
        let pool = PgPool::connect_lazy("postgres://u:p@127.0.0.1:1/db").unwrap();
        for rust_recorder in [false, true] {
            let (shutdown_tx, _) = watch::channel(false);
            let wakes = achilles_meetings::RecordingWakes::new(None);
            let workers =
                RecordingWorkers::spawn(&pool, None, None, None, false, &wakes, &shutdown_tx)
                    .cover_rust_recordings(&pool, rust_recorder, &wakes, &shutdown_tx);
            assert_eq!(workers.reconcile.is_some(), rust_recorder);
            shutdown_tx.send(true).unwrap();
            tokio::time::timeout(Duration::from_secs(30), workers.join())
                .await
                .expect("every worker stops on shutdown");
        }
    }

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
