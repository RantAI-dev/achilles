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
use achilles_workspace::WorkspaceService;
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
    compaction_worker: Mutex<Option<JoinHandle<()>>>,
}

impl CrdtBoot {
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
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How long a room shutdown may wait for checkpoints when the whole shutdown has
/// `shutdown_timeout`: the timeout minus 2 s for the steps after it (the gateway drain
/// before, the worker stop after), and never less than half of it, so a short timeout
/// still leaves room for a checkpoint to land.
fn checkpoint_wait(shutdown_timeout: Duration) -> Duration {
    let minus_two = shutdown_timeout
        .checked_sub(Duration::from_secs(2))
        .unwrap_or(Duration::ZERO);
    (shutdown_timeout / 2).max(minus_two)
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

/// Builds the store, the room manager and the compaction worker, and spawns the worker.
/// `notify` is the shared outbox wake every other writer uses.
#[allow(
    clippy::too_many_arguments,
    reason = "boot gathers one dependency per existing service"
)]
pub fn build(
    pool: PgPool,
    workspace: WorkspaceService,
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
            .with_outbox_wake(notify),
    );
    let room_store: Arc<dyn RoomStore> = store.clone();
    let access: Arc<dyn AccessCheck> = Arc::new(WorkspaceAccessCheck::new(workspace.clone()));
    let config = CollabConfig {
        max_frame_bytes,
        shutdown_checkpoint_wait: checkpoint_wait(shutdown_timeout),
        ..CollabConfig::default()
    };
    let manager = RoomManager::new(config, room_store, access, handlers.clone());
    let handler_kinds: HashSet<AssetKind> = handlers.keys().copied().collect();

    let (compaction_shutdown, compaction_rx) = watch::channel(false);
    let compaction_worker = tokio::spawn(run_compaction_worker(store.clone(), compaction_rx));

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
        compaction_worker: Mutex::new(Some(compaction_worker)),
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use achilles_core::config::DbConfig;
    use achilles_db::Db;

    use super::*;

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
}
