//! Boot wiring of the document sync: one store with the Docs handler, one room manager
//! over it, and the compaction worker on its own shutdown signal. Shutdown runs in order:
//! the gateway drains its sockets, the rooms drain and checkpoint, and only then does the
//! compaction worker stop, so no checkpoint write races a compaction.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use achilles_collab::AccessCheck;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::store::RoomStore;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    CompactionExtractor, CrdtAssetHandler, CrdtConfig, CrdtStore, run_compaction_worker,
};
use achilles_docs::DocsHandler;
use achilles_realtime::gateway::Gateway;
use achilles_realtime::ticket::TicketStore;
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use sqlx::PgPool;
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;

use crate::auth::AuthState;
use crate::crdt::CrdtState;
use crate::crdt::access::WorkspaceAccessCheck;
use crate::serve::ServerError;

/// The wired document sync: the route state, plus the compaction worker's own shutdown
/// signal and handle, kept apart from the server-wide shutdown so the drain order holds.
pub struct CrdtBoot {
    pub state: CrdtState,
    compaction_shutdown: watch::Sender<bool>,
    compaction_receiver: Mutex<Option<watch::Receiver<bool>>>,
    compaction_store: Arc<CrdtStore>,
    compaction_worker: Mutex<Option<JoinHandle<()>>>,
}

impl CrdtBoot {
    /// Starts the compaction worker, where the other background workers start: after the
    /// listener binds, so a boot that fails before then never polls the database. A second
    /// call does nothing, because the receiver has already gone to the worker.
    pub fn spawn_worker(&self) {
        let receiver = lock(&self.compaction_receiver).take();
        let Some(receiver) = receiver else {
            return;
        };
        let worker = tokio::spawn(run_compaction_worker(
            Arc::clone(&self.compaction_store),
            receiver,
        ));
        *lock(&self.compaction_worker) = Some(worker);
    }

    /// Drains the rooms and checkpoints, then stops the compaction worker. Call only after
    /// the gateway has drained its sockets, so no room gains a member after this starts.
    pub async fn drain_after_gateway(&self) {
        self.state.manager.shutdown().await;
        let _ = self.compaction_shutdown.send(true);
        if let Some(worker) = self.take_worker() {
            let _ = worker.await;
        }
    }

    fn take_worker(&self) -> Option<JoinHandle<()>> {
        lock(&self.compaction_worker).take()
    }

    /// The store the compaction worker runs on, so a pg test can compact through the
    /// store `build` wired instead of one it assembles itself.
    #[cfg(any(test, feature = "pg-tests"))]
    pub fn compaction_store(&self) -> Arc<CrdtStore> {
        Arc::clone(&self.compaction_store)
    }
}

impl Drop for CrdtBoot {
    fn drop(&mut self) {
        // Signal rather than rely on the sender disappearing with the fields: no path
        // leaves a spawned worker running after the boot is gone.
        let _ = self.compaction_shutdown.send(true);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How long a room shutdown may wait for checkpoints when the whole shutdown has
/// `shutdown_timeout`: the timeout minus 2 s, and never less than half of it, so a
/// short timeout still leaves room for a checkpoint to land. The 2 s margin is the
/// gateway's share: `shutdown_budget` gives it the whole margin, so the compaction
/// worker stop after the rooms has no share of its own and runs on what is left. The
/// outer shutdown bound may cut that stop short, which loses nothing: acknowledged
/// updates are already committed, and an interrupted compaction transaction rolls back.
fn checkpoint_wait(shutdown_timeout: Duration) -> Duration {
    let minus_two = shutdown_timeout
        .checked_sub(Duration::from_secs(2))
        .unwrap_or(Duration::ZERO);
    (shutdown_timeout / 2).max(minus_two)
}

/// Splits the whole shutdown timeout between the gateway drain and the room checkpoint
/// wait: `(gateway, checkpoint)`. Rooms keep their `checkpoint_wait` share and the
/// gateway gets the rest, so a socket lease ignoring the close cannot spend the share
/// rooms need to land their checkpoints. The shares sum to at most `shutdown_timeout`.
pub(crate) fn shutdown_budget(shutdown_timeout: Duration) -> (Duration, Duration) {
    let checkpoint = checkpoint_wait(shutdown_timeout);
    let gateway = shutdown_timeout.saturating_sub(checkpoint);
    (gateway, checkpoint)
}

/// Boot fails when a handler accepts updates the store would refuse: a room must never
/// accept an update its own commit then rejects.
fn check_handler_limits(
    handlers: &HashMap<AssetKind, Arc<dyn CrdtAssetHandler>>,
    store_config: &CrdtConfig,
) -> Result<(), ServerError> {
    for (kind, handler) in handlers {
        let handler_bytes = handler.limits().max_update_bytes;
        if handler_bytes > store_config.max_update_bytes {
            return Err(ServerError::CrdtHandlerLimit {
                kind: *kind,
                handler_bytes,
                store_bytes: store_config.max_update_bytes,
            });
        }
    }
    Ok(())
}

/// Builds the store and the room manager, but does not spawn the compaction worker:
/// the caller starts it with `spawn_worker` once its listener has bound. `notify` is
/// the shared outbox wake every other writer uses. `hooks` must be the registry the
/// `WorkspaceService` was built with, so compaction releases through the same releaser.
#[allow(
    clippy::too_many_arguments,
    reason = "boot gathers one dependency per existing service"
)]
pub fn build(
    pool: PgPool,
    workspace: WorkspaceService,
    hooks: &WorkspaceHooks,
    notify: Arc<Notify>,
    tickets: Arc<TicketStore>,
    gateway: Arc<Gateway>,
    auth: AuthState,
    allowed_origins: Vec<String>,
    max_frame_bytes: usize,
    shutdown_timeout: Duration,
) -> Result<CrdtBoot, ServerError> {
    let docs = Arc::new(DocsHandler::new(pool.clone()));
    let handler: Arc<dyn CrdtAssetHandler> = docs.clone();
    let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> =
        HashMap::from([(AssetKind::Doc, handler)]);
    let store_config = CrdtConfig::default();
    check_handler_limits(&handlers, &store_config)?;

    let extractor: Arc<dyn CompactionExtractor> = docs;
    let store = Arc::new(
        CrdtStore::new(pool)
            .with_config(store_config)
            .with_extractor(extractor)
            .with_outbox_wake(notify)
            .with_reservation_releaser(hooks.reservation_releaser().clone()),
    );
    let room_store: Arc<dyn RoomStore> = store.clone();
    let access: Arc<dyn AccessCheck> = Arc::new(WorkspaceAccessCheck::new(workspace.clone()));
    let config = CollabConfig {
        max_frame_bytes,
        shutdown_checkpoint_wait: shutdown_budget(shutdown_timeout).1,
        ..CollabConfig::default()
    };
    let manager = RoomManager::new(config, room_store, access, handlers.clone());
    let handler_kinds: HashSet<AssetKind> = handlers.keys().copied().collect();

    let (compaction_shutdown, compaction_receiver) = watch::channel(false);
    let compaction_store = Arc::clone(&store);

    Ok(CrdtBoot {
        state: CrdtState::new(
            auth,
            workspace,
            store,
            manager,
            tickets,
            gateway,
            allowed_origins,
            handler_kinds,
            max_frame_bytes,
        ),
        compaction_shutdown,
        compaction_receiver: Mutex::new(Some(compaction_receiver)),
        compaction_store,
        compaction_worker: Mutex::new(None),
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use achilles_core::config::{DbConfig, WebConfig};
    use achilles_db::Db;
    use uuid::Uuid;

    use super::*;

    struct InactiveSessions;

    impl achilles_realtime::gateway::SessionCheck for InactiveSessions {
        fn session_by_id(
            &self,
            _session_id: Uuid,
        ) -> achilles_realtime::BoxFuture<
            '_,
            Result<achilles_auth::SessionContext, achilles_realtime::gateway::SessionCheckError>,
        > {
            Box::pin(async { Err(achilles_realtime::gateway::SessionCheckError::Inactive) })
        }
    }

    struct EmptyVisibility;

    impl achilles_realtime::gateway::PresenceVisibility for EmptyVisibility {
        fn visible<'a>(
            &'a self,
            _viewer: &'a achilles_auth::SessionContext,
            _targets: &'a [Uuid],
        ) -> achilles_realtime::BoxFuture<
            'a,
            Result<HashSet<Uuid>, achilles_realtime::gateway::VisibilityError>,
        > {
            Box::pin(async { Ok(HashSet::new()) })
        }
    }

    /// A boot over a pool that reaches nothing: building it must not query, and a worker
    /// spawned from it fails its polls fast instead of hanging on a connection.
    fn test_boot() -> CrdtBoot {
        let db = Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(100),
        })
        .unwrap();
        let pool = db.pool().clone();
        let perm: Arc<dyn achilles_perm::PermissionService> =
            Arc::new(achilles_perm::PgPermissionService::new(pool.clone()));
        let workspace = WorkspaceService::new(
            pool.clone(),
            perm,
            achilles_workspace::WorkspaceHooks::default(),
        );
        let tickets = Arc::new(TicketStore::new(
            Arc::new(achilles_realtime::clock::SystemClock),
            achilles_realtime::ticket::TicketSettings::default(),
        ));
        let gateway = Gateway::new(
            achilles_realtime::gateway::GatewaySettings::default(),
            Arc::clone(&tickets),
            Arc::new(InactiveSessions),
            Arc::new(EmptyVisibility),
            Arc::new(achilles_realtime::bus::BroadcastBus::new(16)),
        );
        let auth_service = Arc::new(achilles_auth::AuthService::new(
            pool.clone(),
            Arc::new(achilles_auth::LogOnly),
            achilles_auth::AuthSettings {
                web_origin: "http://web.allowed.test".to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let auth = AuthState::new(
            auth_service,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: "http://web.allowed.test".to_owned(),
                trusted_proxies: Vec::new(),
            },
            false,
            Duration::from_secs(3600),
        );
        let contributors = crate::storage_boot::quota_contributors();
        let hooks = crate::storage_boot::workspace_hooks(1_000_000, &contributors).unwrap();
        build(
            pool,
            workspace,
            &hooks,
            Arc::new(Notify::new()),
            tickets,
            gateway,
            auth,
            vec!["http://web.allowed.test".to_owned()],
            1_048_576,
            Duration::from_secs(10),
        )
        .unwrap()
    }

    #[test]
    fn checkpoint_wait_leaves_room_after_it_at_500ms_10s_and_120s() {
        assert_eq!(
            checkpoint_wait(Duration::from_millis(500)),
            Duration::from_millis(250),
            "half of a sub-2s timeout, since timeout minus 2s is nothing"
        );
        assert_eq!(
            checkpoint_wait(Duration::from_secs(10)),
            Duration::from_secs(8),
            "10 s minus 2 s"
        );
        assert_eq!(
            checkpoint_wait(Duration::from_secs(120)),
            Duration::from_secs(118),
            "120 s minus 2 s"
        );
    }

    #[test]
    fn shutdown_budget_shares_never_exceed_the_timeout_and_checkpoint_stays_positive() {
        let mut cases: Vec<Duration> = (0..=120).map(Duration::from_secs).collect();
        cases.extend([
            Duration::from_millis(1),
            Duration::from_millis(500),
            Duration::from_millis(999),
            Duration::from_millis(1500),
        ]);
        for timeout in cases {
            let (gateway, checkpoint) = shutdown_budget(timeout);
            assert!(
                gateway + checkpoint <= timeout,
                "shares exceed {timeout:?}: gateway {gateway:?}, checkpoint {checkpoint:?}"
            );
            if timeout >= Duration::from_secs(1) {
                assert!(
                    checkpoint > Duration::ZERO,
                    "the checkpoint share of {timeout:?} must be positive"
                );
            }
        }
    }

    #[tokio::test]
    async fn a_handler_above_the_store_limit_refuses_boot_and_equal_passes() {
        let db = Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(100),
        })
        .unwrap();
        let handler: Arc<dyn CrdtAssetHandler> = Arc::new(DocsHandler::new(db.pool().clone()));
        let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> =
            HashMap::from([(AssetKind::Doc, handler)]);
        assert_eq!(
            handlers
                .get(&AssetKind::Doc)
                .expect("the docs handler")
                .limits()
                .max_update_bytes,
            1_048_576
        );

        check_handler_limits(&handlers, &CrdtConfig::default()).unwrap();

        let small_store = CrdtConfig {
            max_update_bytes: 1024,
            ..CrdtConfig::default()
        };
        let err = check_handler_limits(&handlers, &small_store).unwrap_err();
        assert!(
            matches!(
                err,
                ServerError::CrdtHandlerLimit {
                    kind: AssetKind::Doc,
                    handler_bytes: 1_048_576,
                    store_bytes: 1024,
                }
            ),
            "unexpected error: {err:?}"
        );
    }

    #[tokio::test]
    async fn build_starts_no_worker_and_drop_stops_a_spawned_one() {
        let boot = test_boot();
        assert!(
            lock(&boot.compaction_worker).is_none(),
            "build starts no worker, so a boot failing later never polls the database"
        );
        assert!(
            lock(&boot.compaction_receiver).is_some(),
            "the receiver waits for spawn_worker"
        );

        boot.spawn_worker();
        assert!(
            lock(&boot.compaction_worker).is_some(),
            "spawn_worker starts the worker"
        );
        boot.spawn_worker();
        assert!(
            lock(&boot.compaction_receiver).is_none(),
            "a second spawn_worker hands out no second receiver"
        );

        let probe = boot.compaction_shutdown.subscribe();
        let worker = boot.take_worker().expect("the spawned worker");
        // Let the worker run: its first poll fails on the unreachable pool, so the drop
        // below lands while it waits for the next poll, not before it ever ran.
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!worker.is_finished(), "the worker waits for the next poll");
        drop(boot);
        assert!(
            *probe.borrow(),
            "dropping the boot sends the shutdown signal on its own"
        );
        // Under the 5 s poll interval: the signal must end the wait, not the interval.
        tokio::time::timeout(Duration::from_secs(2), worker)
            .await
            .expect("the worker stops after the drop")
            .unwrap();
    }

    #[tokio::test]
    async fn drain_and_join_workers_drains_then_joins_every_handle() {
        use std::net::{IpAddr, Ipv4Addr};
        use std::sync::atomic::{AtomicBool, Ordering};

        let boot = Arc::new(test_boot());
        boot.spawn_worker();
        let probe = boot.compaction_shutdown.subscribe();
        let gateway = Arc::clone(&boot.state.gateway);
        let localhost = IpAddr::V4(Ipv4Addr::LOCALHOST);
        assert!(
            gateway.admit(localhost).is_ok(),
            "the gateway admits before the drain"
        );

        // Seven worker handles pending on one release gate, each marking itself done.
        let (release_tx, release_rx) = watch::channel(false);
        let mut flags = Vec::new();
        let mut handles = Vec::new();
        for _ in 0..7 {
            let flag = Arc::new(AtomicBool::new(false));
            flags.push(Arc::clone(&flag));
            let mut release = release_rx.clone();
            handles.push(tokio::spawn(async move {
                while !*release.borrow() {
                    if release.changed().await.is_err() {
                        break;
                    }
                }
                flag.store(true, Ordering::SeqCst);
            }));
        }
        let [h1, h2, h3, h4, h5, h6, h7]: [JoinHandle<()>; 7] = handles.try_into().unwrap();

        // Real recording workers over an unreachable pool, left unsignalled: only the
        // storage reconcile loop runs, sleeping until its shutdown signal.
        let rec_db = Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(100),
        })
        .unwrap();
        let (rec_shutdown_tx, _rec_shutdown_rx) = watch::channel(false);
        let recording_workers = crate::recordings::RecordingWorkers::spawn(
            rec_db.pool(),
            None,
            None,
            None,
            false,
            &achilles_meetings::RecordingWakes::new(None),
            &rec_shutdown_tx,
        );

        let drain_gateway = Arc::clone(&gateway);
        let drain_boot = Arc::clone(&boot);
        let drain = tokio::spawn(async move {
            crate::serve::drain_and_join_workers(
                &drain_gateway,
                &drain_boot,
                Duration::from_secs(2),
                h1,
                h2,
                h3,
                h4,
                h5,
                h6,
                h7,
                recording_workers,
            )
            .await;
        });

        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            !drain.is_finished(),
            "the drain waits for every worker handle"
        );
        release_tx.send(true).expect("release the worker handles");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            !drain.is_finished(),
            "the drain waits for the recording workers after every handle"
        );
        rec_shutdown_tx
            .send(true)
            .expect("signal the recording workers");
        tokio::time::timeout(Duration::from_secs(10), drain)
            .await
            .expect("the drain finishes once every worker is signalled")
            .unwrap();

        assert!(
            flags.iter().all(|flag| flag.load(Ordering::SeqCst)),
            "every worker handle ran to completion"
        );
        assert!(
            matches!(
                gateway.admit(localhost),
                Err(achilles_realtime::gateway::AdmitError::ShuttingDown)
            ),
            "the gateway drained before the workers were joined"
        );
        assert!(
            *probe.borrow(),
            "drain_after_gateway reached: the compaction shutdown signal was sent"
        );
        assert!(
            lock(&boot.compaction_worker).is_none(),
            "drain_after_gateway reached: the compaction worker handle was taken to join it"
        );
    }
}
