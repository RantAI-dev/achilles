//! Boot wiring of the document sync: one store with the Docs, Sheets and Slides handlers, one
//! room manager over it, the compaction worker on its own shutdown signal, and the revocation tailer
//! that rechecks sockets after a permission delete. Shutdown runs in order: the tailer
//! is signalled first (in `drain_and_join_workers`), the gateway drains its sockets,
//! the tailer is joined, the rooms drain and checkpoint, and only then does the
//! compaction worker stop, so no checkpoint write races a compaction and no recheck
//! races the drain.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use achilles_collab::AccessCheck;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::store::RoomStore;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{CrdtAssetHandler, CrdtConfig, CrdtStore, run_compaction_worker};
use achilles_docs::DocsHandler;
use achilles_realtime::gateway::Gateway;
use achilles_realtime::ticket::TicketStore;
use achilles_sheets::SheetsHandler;
use achilles_slides::SlidesHandler;
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use sqlx::PgPool;
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;

use crate::auth::AuthState;
use crate::crdt::CrdtState;
use crate::crdt::access::WorkspaceAccessCheck;
use crate::crdt::revocation::AskedRechecks;
use crate::serve::ServerError;

/// The wired document sync: the route state, plus the compaction worker's own shutdown
/// signal and handle, kept apart from the server-wide shutdown so the drain order holds.
pub struct CrdtBoot {
    pub state: CrdtState,
    /// The largest document a room of each kind takes, for what writes a document whole.
    pub(crate) document_limits: HashMap<AssetKind, usize>,
    /// What requests ask the revocation tailer to recheck.
    pub(crate) asked_rechecks: AskedRechecks,
    compaction_shutdown: watch::Sender<bool>,
    compaction_receiver: Mutex<Option<watch::Receiver<bool>>>,
    compaction_store: Arc<CrdtStore>,
    compaction_worker: Mutex<Option<JoinHandle<()>>>,
    revocation_shutdown: watch::Sender<bool>,
    revocation_receiver: Mutex<Option<watch::Receiver<bool>>>,
    revocation_pool: PgPool,
    revocation_worker: Mutex<Option<JoinHandle<()>>>,
}

impl CrdtBoot {
    /// Starts the compaction worker, where the other background workers start: after the
    /// listener binds, so a boot that fails before then never polls the database. A second
    /// call does nothing, because the receiver has already gone to the worker.
    pub fn spawn_worker(&self) {
        if let Some(receiver) = lock(&self.compaction_receiver).take() {
            let worker = tokio::spawn(run_compaction_worker(
                Arc::clone(&self.compaction_store),
                receiver,
            ));
            *lock(&self.compaction_worker) = Some(worker);
        }
        // The tailer spawns here, but spawning alone cannot guarantee its watermark
        // precedes an accepted socket: a join may be checked, its grant deleted, and
        // only then the watermark snapshot read, leaving that row below the boot
        // cursor. Its first polls therefore recheck every live room (the owed `All`),
        // which covers that socket.
        if let Some(receiver) = lock(&self.revocation_receiver).take() {
            let worker = tokio::spawn(crate::crdt::revocation::run_revocation_tailer(
                self.revocation_pool.clone(),
                Arc::clone(&self.state.manager),
                self.asked_rechecks.clone(),
                receiver,
            ));
            *lock(&self.revocation_worker) = Some(worker);
        }
    }

    /// Signals the revocation tailer to stop. Its handle is joined at the head of
    /// `drain_after_gateway`, before the rooms drain.
    pub fn stop_revocation_tailer(&self) {
        let _ = self.revocation_shutdown.send(true);
    }

    /// Stops the revocation tailer, drains the rooms and checkpoints, then stops the
    /// compaction worker. Call only after the gateway has drained its sockets, so no room
    /// gains a member after this starts.
    pub async fn drain_after_gateway(&self) {
        // Stop and join the tailer before the rooms drain: it rechecks into those rooms,
        // and a recheck racing the drain would both be late and unordered. The tailer
        // aborts a poll in flight on this signal, so this await stays prompt.
        self.stop_revocation_tailer();
        if let Some(worker) = self.take_revocation_worker() {
            let _ = worker.await;
        }
        self.state.manager.shutdown().await;
        let _ = self.compaction_shutdown.send(true);
        if let Some(worker) = self.take_worker() {
            let _ = worker.await;
        }
    }

    fn take_worker(&self) -> Option<JoinHandle<()>> {
        lock(&self.compaction_worker).take()
    }

    fn take_revocation_worker(&self) -> Option<JoinHandle<()>> {
        lock(&self.revocation_worker).take()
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
        let _ = self.revocation_shutdown.send(true);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How long a room shutdown may wait for checkpoints when the whole shutdown has
/// `shutdown_timeout`: the timeout minus 2 s, and never less than half of it, so a
/// short timeout still leaves room for a checkpoint to land. The gateway's share is
/// the rest of the timeout: at 4 s or more it is the whole 2 s margin, and below
/// 4 s it is half the timeout, because the checkpoint share is then the other half.
/// Either way the compaction worker stop after the rooms has no share of its own and
/// runs on what is left. The outer shutdown bound may cut that stop short, which
/// loses nothing: acknowledged updates are already committed, and an interrupted
/// compaction transaction rolls back.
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
    let sheets = Arc::new(SheetsHandler::new());
    let slides = Arc::new(SlidesHandler::with_database(pool.clone()));
    let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> = HashMap::from([
        (AssetKind::Doc, docs.clone() as Arc<dyn CrdtAssetHandler>),
        (AssetKind::Sheet, sheets.clone()),
        (AssetKind::Slide, slides.clone()),
    ]);
    let store_config = CrdtConfig::default();
    check_handler_limits(&handlers, &store_config)?;

    let revocation_pool = pool.clone();
    let store = Arc::new(
        CrdtStore::new(pool)
            .with_config(store_config)
            .with_extractor(docs)
            .with_extractor(sheets)
            .with_extractor(slides)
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
    let (revocation_shutdown, revocation_receiver) = watch::channel(false);
    let compaction_store = Arc::clone(&store);

    let document_limits = handlers
        .iter()
        .map(|(kind, handler)| (*kind, handler.limits().max_document_bytes))
        .collect();
    Ok(CrdtBoot {
        document_limits,
        asked_rechecks: AskedRechecks::default(),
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
        revocation_shutdown,
        revocation_receiver: Mutex::new(Some(revocation_receiver)),
        revocation_pool,
        revocation_worker: Mutex::new(None),
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use achilles_core::config::{DbConfig, WebConfig};
    use achilles_crdt::WireUpdate;
    use achilles_db::Db;
    use uuid::Uuid;
    use yrs::updates::decoder::Decode;
    use yrs::{Map, Out, ReadTxn, Transact, Update, XmlFragment, XmlOut, XmlTextPrelim};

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
        let contributors = crate::storage_boot::quota_contributors();
        let hooks = crate::storage_boot::workspace_hooks(1_000_000, &contributors).unwrap();
        let workspace = WorkspaceService::new(pool.clone(), perm, hooks.clone());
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
    async fn docs_sheets_and_slides_are_registered() {
        let boot = test_boot();
        assert_eq!(
            boot.state.handler_kinds,
            HashSet::from([AssetKind::Doc, AssetKind::Sheet, AssetKind::Slide])
        );
    }

    /// The room makes an update that costs much to apply wait for one of the server's slots. A
    /// handler that does not count its updates would put every edit of a deck in that line.
    #[tokio::test]
    async fn an_ordinary_edit_of_a_deck_is_not_a_heavy_update() {
        let seeded = || {
            let doc = achilles_crdt::new_document();
            let seed = Update::decode_v1(achilles_slides::SEED).unwrap();
            doc.transact_mut().apply_update(seed).unwrap();
            doc
        };
        // What a client sends when a person types into the title of the first slide.
        let client = seeded();
        let pages = client.get_or_insert_map("pages");
        let typed = {
            let mut txn = client.transact_mut();
            let before = txn.state_vector();
            let title = ["s1", "elements", "title"].iter().fold(pages, |map, key| {
                let Some(Out::YMap(child)) = map.get(&txn, key) else {
                    panic!("the seed has no {key}");
                };
                child
            });
            let Some(Out::YXmlFragment(body)) = title.get(&txn, "body") else {
                panic!("the title has no body");
            };
            let Some(XmlOut::Element(paragraph)) = body.get(&txn, 0) else {
                panic!("the body has no paragraph");
            };
            paragraph.push_back(&mut txn, XmlTextPrelim::new("Quarterly review"));
            txn.encode_state_as_update_v1(&before)
        };

        // A handler with a database, made here the way `build` makes the one it registers.
        let handler = SlidesHandler::with_database(test_boot().revocation_pool.clone());
        let stored = seeded();
        let mut room = handler.room_state(&stored);
        let update = WireUpdate::decode(&typed).unwrap();
        let cost = handler.check_update(&stored, &update, &mut *room).unwrap();
        assert!(cost > 0, "the handler did not count the update");
        assert!(cost < achilles_collab::HEAVY_UPDATE_COST, "cost {cost}");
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
        assert!(
            lock(&boot.revocation_worker).is_none(),
            "build starts no revocation tailer either"
        );
        assert!(
            lock(&boot.revocation_receiver).is_some(),
            "the tailer receiver waits for spawn_worker"
        );

        boot.spawn_worker();
        assert!(
            lock(&boot.compaction_worker).is_some(),
            "spawn_worker starts the worker"
        );
        assert!(
            lock(&boot.revocation_worker).is_some(),
            "spawn_worker starts the revocation tailer"
        );
        boot.spawn_worker();
        assert!(
            lock(&boot.compaction_receiver).is_none(),
            "a second spawn_worker hands out no second receiver"
        );
        assert!(
            lock(&boot.revocation_receiver).is_none(),
            "a second spawn_worker hands out no second tailer receiver"
        );

        let probe = boot.compaction_shutdown.subscribe();
        let revocation_probe = boot.revocation_shutdown.subscribe();
        let revocation_worker = boot.take_revocation_worker().expect("the spawned tailer");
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
        assert!(
            *revocation_probe.borrow(),
            "dropping the boot also signals the revocation tailer"
        );
        tokio::time::timeout(Duration::from_secs(2), revocation_worker)
            .await
            .expect("the tailer stops after the drop")
            .unwrap();
        // Under the 5 s poll interval: the signal must end the wait, not the interval.
        tokio::time::timeout(Duration::from_secs(2), worker)
            .await
            .expect("the worker stops after the drop")
            .unwrap();
    }

    /// Which gated worker a drain scenario releases last, so the drain is pending on
    /// that worker alone before it is released.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum LastBlocker {
        Handle(usize),
        Recording,
        Compaction,
        Tailer,
    }

    /// One worker gate: the worker waits for its own release, then sends its own done
    /// signal, so the test observes each worker's completion on its own channel.
    struct Gate {
        release: Option<tokio::sync::oneshot::Sender<()>>,
        done: Option<tokio::sync::oneshot::Receiver<()>>,
        finished: Arc<AtomicBool>,
    }

    fn gated_worker() -> (Gate, JoinHandle<()>) {
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let finished = Arc::new(AtomicBool::new(false));
        let worker_finished = Arc::clone(&finished);
        let handle = tokio::spawn(async move {
            let _ = release_rx.await;
            worker_finished.store(true, Ordering::SeqCst);
            let _ = done_tx.send(());
        });
        (
            Gate {
                release: Some(release_tx),
                done: Some(done_rx),
                finished,
            },
            handle,
        )
    }

    async fn release_gate(gate: &mut Gate) {
        gate.release
            .take()
            .expect("each gate is released once")
            .send(())
            .expect("the gated worker is waiting for its release");
        let done = gate.done.take().expect("each gate signals done once");
        tokio::time::timeout(Duration::from_secs(10), done)
            .await
            .expect("the gated worker finishes after its release")
            .expect("the gated worker sends its done signal");
    }

    /// Polls the drain once, with a noop waker, and reports whether it completed.
    /// The noop waker is safe because every poll's result is asserted, and the
    /// test drives every release and re-polls.
    fn drain_is_ready<F: std::future::Future<Output = ()>>(
        drain: &mut std::pin::Pin<Box<F>>,
    ) -> bool {
        let waker = std::task::Waker::noop();
        let mut cx = std::task::Context::from_waker(waker);
        drain.as_mut().poll(&mut cx).is_ready()
    }

    fn assert_drain_pending<F: std::future::Future<Output = ()>>(
        drain: &mut std::pin::Pin<Box<F>>,
        before: &str,
    ) {
        assert!(!drain_is_ready(drain), "the drain finished before {before}");
    }

    /// Waits until the storage reconcile loop has stopped. With no egress or blob
    /// workers spawned, that loop holds the only shutdown receiver, and the receiver
    /// drops when its future ends, so the sender's receiver count reaches zero.
    async fn wait_recording_finished(shutdown: &watch::Sender<bool>) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while shutdown.receiver_count() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the storage reconcile loop stops after its shutdown signal");
    }

    async fn drain_scenario(last: LastBlocker) {
        use std::net::{IpAddr, Ipv4Addr};

        let boot = Arc::new(test_boot());
        let probe = boot.compaction_shutdown.subscribe();
        let gateway = Arc::clone(&boot.state.gateway);
        let localhost = IpAddr::V4(Ipv4Addr::LOCALHOST);
        assert!(
            gateway.admit(localhost).is_ok(),
            "the gateway admits before the drain"
        );

        // The compaction slot takes a gated handle instead of the spawned worker:
        // the drain cannot finish past it until this test releases it, so a drain
        // that only takes the handle without awaiting it finishes early.
        let (mut compaction_gate, compaction_handle) = gated_worker();
        *lock(&boot.compaction_worker) = Some(compaction_handle);
        // The tailer slot likewise: the drain must stop and join it before the rooms
        // drain, so a drain that drops it finishes before this gate is released.
        let (mut tailer_gate, tailer_handle) = gated_worker();
        *lock(&boot.revocation_worker) = Some(tailer_handle);

        let mut gates = Vec::new();
        let mut handles = Vec::new();
        for _ in 0..9 {
            let (gate, handle) = gated_worker();
            gates.push(gate);
            handles.push(handle);
        }
        let [h1, h2, h3, h4, h5, h6, h7, h8, h9]: [JoinHandle<()>; 9] = handles.try_into().unwrap();

        // Real recording workers over an unreachable pool: only the storage
        // reconcile loop is spawned, sleeping until its shutdown signal. The
        // other four `RecordingWorkers::join` members are not spawned here, so
        // dropping any of them from the join goes undetected by this scenario.
        let rec_db = Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(100),
        })
        .unwrap();
        let (rec_shutdown_tx, _) = watch::channel(false);
        let recording_workers = crate::recordings::RecordingWorkers::spawn(
            rec_db.pool(),
            None,
            None,
            None,
            false,
            &achilles_meetings::RecordingWakes::new(None),
            &rec_shutdown_tx,
        );

        let mut drain = Box::pin(crate::serve::drain_and_join_workers(
            &gateway,
            &boot,
            Duration::from_secs(2),
            h1,
            h2,
            h3,
            h4,
            h5,
            h6,
            h7,
            h8,
            h9,
            recording_workers,
        ));
        let last_handle = match last {
            LastBlocker::Handle(index) => Some(index),
            LastBlocker::Recording | LastBlocker::Compaction | LastBlocker::Tailer => None,
        };
        let last_worker = match last {
            LastBlocker::Handle(0) => "the dispatcher handle was released",
            LastBlocker::Handle(1) => "the notify consumer handle was released",
            LastBlocker::Handle(2) => "the sweeper handle was released",
            LastBlocker::Handle(3) => "the recovery handle was released",
            LastBlocker::Handle(4) => "the purge trash handle was released",
            LastBlocker::Handle(5) => "the version thinning handle was released",
            LastBlocker::Handle(6) => "the file version thinning handle was released",
            LastBlocker::Handle(7) => "the session repair handle was released",
            LastBlocker::Handle(8) => "the leftover repair handle was released",
            LastBlocker::Handle(_) => "a worker handle was released",
            LastBlocker::Recording => "the recording workers stopped",
            LastBlocker::Compaction => "the compaction worker was released",
            LastBlocker::Tailer => "the revocation tailer was released",
        };

        // The first poll starts the drain: the gateway refuses new admissions.
        assert_drain_pending(&mut drain, last_worker);
        assert!(
            matches!(
                gateway.admit(localhost),
                Err(achilles_realtime::gateway::AdmitError::ShuttingDown)
            ),
            "the gateway shutdown began when the drain started"
        );

        if last != LastBlocker::Compaction {
            release_gate(&mut compaction_gate).await;
            assert_drain_pending(&mut drain, last_worker);
        }
        if last != LastBlocker::Tailer {
            release_gate(&mut tailer_gate).await;
            assert_drain_pending(&mut drain, last_worker);
        }
        if last != LastBlocker::Recording {
            rec_shutdown_tx
                .send(true)
                .expect("signal the recording workers");
            wait_recording_finished(&rec_shutdown_tx).await;
            assert_drain_pending(&mut drain, last_worker);
        }
        for (index, gate) in gates.iter_mut().enumerate() {
            if Some(index) == last_handle {
                continue;
            }
            release_gate(gate).await;
            assert_drain_pending(&mut drain, last_worker);
        }
        match last {
            LastBlocker::Handle(index) => {
                let gate = gates
                    .iter_mut()
                    .enumerate()
                    .find_map(|(i, gate)| (i == index).then_some(gate))
                    .expect("the last handle gate");
                release_gate(gate).await;
            }
            LastBlocker::Recording => {
                rec_shutdown_tx
                    .send(true)
                    .expect("signal the recording workers");
            }
            LastBlocker::Compaction => {
                release_gate(&mut compaction_gate).await;
            }
            LastBlocker::Tailer => {
                release_gate(&mut tailer_gate).await;
            }
        }
        tokio::time::timeout(Duration::from_secs(10), drain.as_mut())
            .await
            .expect("the drain finishes after the last worker is released");

        assert!(
            gates
                .iter()
                .all(|gate| gate.finished.load(Ordering::SeqCst)),
            "every worker handle ran to completion"
        );
        assert!(
            compaction_gate.finished.load(Ordering::SeqCst),
            "the compaction worker ran to completion"
        );
        assert!(
            tailer_gate.finished.load(Ordering::SeqCst),
            "the revocation tailer ran to completion"
        );
        assert!(
            matches!(
                gateway.admit(localhost),
                Err(achilles_realtime::gateway::AdmitError::ShuttingDown)
            ),
            "the gateway shut down as part of the drain"
        );
        assert!(
            *probe.borrow(),
            "drain_after_gateway reached: the compaction shutdown signal was sent"
        );
        assert!(
            lock(&boot.compaction_worker).is_none(),
            "drain_after_gateway took the compaction worker handle from its slot"
        );
        assert!(
            lock(&boot.revocation_worker).is_none(),
            "drain_after_gateway took the revocation tailer handle from its slot"
        );
    }

    #[tokio::test]
    async fn the_tailer_ends_before_the_rooms_begin_to_drain() {
        let boot = Arc::new(test_boot());
        assert!(
            !boot.state.manager.is_shutting_down(),
            "the rooms are open before the drain"
        );
        let (mut tailer_gate, tailer_handle) = gated_worker();
        *lock(&boot.revocation_worker) = Some(tailer_handle);

        let mut drain = Box::pin(boot.drain_after_gateway());
        assert_drain_pending(&mut drain, "the tailer is released");
        assert!(
            !boot.state.manager.is_shutting_down(),
            "the rooms must not begin draining while the tailer is still running"
        );

        release_gate(&mut tailer_gate).await;
        tokio::time::timeout(Duration::from_secs(10), drain.as_mut())
            .await
            .expect("the drain finishes once the tailer ends");
        assert!(
            boot.state.manager.is_shutting_down(),
            "the rooms drained after the tailer ended"
        );
        assert!(
            lock(&boot.revocation_worker).is_none(),
            "the tailer handle was taken and joined"
        );
    }

    #[tokio::test]
    async fn drain_and_join_workers_drains_then_joins_every_handle() {
        // Each scenario leaves a different worker gated last, so the pending
        // assertion before the final release isolates that one worker: dropping
        // it from the join finishes the drain early in its own scenario.
        for last in [
            LastBlocker::Handle(0),
            LastBlocker::Handle(1),
            LastBlocker::Handle(2),
            LastBlocker::Handle(3),
            LastBlocker::Handle(4),
            LastBlocker::Handle(5),
            LastBlocker::Handle(6),
            LastBlocker::Handle(7),
            LastBlocker::Handle(8),
            LastBlocker::Recording,
            LastBlocker::Compaction,
            LastBlocker::Tailer,
        ] {
            drain_scenario(last).await;
        }
    }
}
