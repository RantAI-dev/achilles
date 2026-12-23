//! The harness of the tests of how many updates apply at once: a room manager over the gated
//! handler, with one fake store for each asset, and reads that never wait on a clock.

#![allow(
    dead_code,
    unused_imports,
    reason = "each test file uses a different part of the harness"
)]

mod handler;

use std::collections::HashMap;
use std::future::Future;
use std::pin::pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::Poll;
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::{AccessCheck, DocRole};
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::store::RoomStore;
use achilles_collab::transport::{BoxFuture, DocOutbound};
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{CompactOutcome, CrdtAssetHandler, CrdtError, DocState, UpdateAck};
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::SessionCheck;
use achilles_realtime::registry::{RegistrySettings, SocketRegistry};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use uuid::Uuid;

pub use handler::{GateHandler, HEAVY, Seen};

use crate::support::{
    Client, FakeAccess, FakeSessions, FakeStore, GENERATION, Next, Peer, new_session, open_socket,
};

/// The fake store holds one asset, so each asset gets its own.
#[derive(Default)]
pub struct Stores {
    by_asset: Mutex<HashMap<Uuid, Arc<FakeStore>>>,
}

impl Stores {
    pub fn of(&self, asset: Uuid) -> Arc<FakeStore> {
        let mut stores = self.by_asset.lock().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(
            stores
                .entry(asset)
                .or_insert_with(|| Arc::new(FakeStore::new())),
        )
    }
}

impl RoomStore for Stores {
    fn load_state(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
    ) -> BoxFuture<'_, Result<DocState, CrdtError>> {
        let store = self.of(asset_id);
        Box::pin(async move { store.load_state(org_id, asset_id).await })
    }

    fn append_updates<'a>(
        &'a self,
        org_id: Uuid,
        asset_id: Uuid,
        expected_generation: i64,
        updates: &'a [&'a [u8]],
    ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
        let store = self.of(asset_id);
        Box::pin(async move {
            store
                .append_updates(org_id, asset_id, expected_generation, updates)
                .await
        })
    }

    fn checkpoint(&self, asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>> {
        let store = self.of(asset_id);
        Box::pin(async move { store.checkpoint(asset_id).await })
    }
}

pub struct Rig {
    pub manager: Arc<RoomManager>,
    pub handler: Arc<GateHandler>,
    pub stores: Arc<Stores>,
    pub access: Arc<FakeAccess>,
    pub sessions: Arc<FakeSessions>,
    pub registry: Arc<SocketRegistry>,
    pub tickets: Arc<TicketStore>,
    pub org: Uuid,
}

/// A held gate keeps a blocking thread, which the runtime waits for when it ends.
impl Drop for Rig {
    fn drop(&mut self) {
        self.handler.open_all();
    }
}

impl Rig {
    /// A server with `slots` slots for heavy updates.
    pub fn new(slots: usize) -> Self {
        Self::with_config(CollabConfig {
            apply_slots: slots,
            ..CollabConfig::default()
        })
    }

    pub fn with_config(config: CollabConfig) -> Self {
        let handler = Arc::new(GateHandler::new());
        let stores = Arc::new(Stores::default());
        let access = Arc::new(FakeAccess::default());
        let sessions = Arc::new(FakeSessions::default());
        let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> = HashMap::from([(
            AssetKind::Doc,
            Arc::clone(&handler) as Arc<dyn CrdtAssetHandler>,
        )]);
        let manager = RoomManager::new(
            config,
            Arc::clone(&stores) as Arc<dyn RoomStore>,
            Arc::clone(&access) as Arc<dyn AccessCheck>,
            handlers,
        );
        let registry = SocketRegistry::new(
            RegistrySettings::default(),
            Arc::clone(&sessions) as Arc<dyn SessionCheck>,
        );
        let tickets = Arc::new(TicketStore::new(
            Arc::new(SystemClock),
            TicketSettings::default(),
        ));
        Self {
            manager,
            handler,
            stores,
            access,
            sessions,
            registry,
            tickets,
            org: Uuid::now_v7(),
        }
    }

    /// A person with no document yet.
    pub fn person(&self) -> SessionContext {
        let session = new_session(self.org);
        self.sessions.add(&session);
        session
    }

    /// Opens a socket of `who` on `asset` as an editor and reads its SYNC.
    pub async fn join(&self, who: &SessionContext, asset: Uuid) -> Client {
        self.access.grant(asset, who, DocRole::Editor, "Editor");
        let mut client = open_socket(&self.manager, &self.registry, &self.tickets, who, asset);
        within("the SYNC", client.expect_sync()).await;
        client
    }

    pub fn committed(&self, asset: Uuid) -> usize {
        self.stores.of(asset).committed().len()
    }

    /// Waits until the apply of `writer` has started.
    pub async fn applying(&self, writer: u64) {
        let mut seen = self.handler.watch();
        within(
            "the apply",
            seen.wait_for(|seen| seen.applies.contains(&writer)),
        )
        .await
        .unwrap();
    }
}

/// One paragraph written by client `writer`.
pub fn line(writer: u64) -> Vec<u8> {
    Peer::new(writer).paragraph("a line")
}

/// Sends one paragraph of `writer`, then lets the socket hand it on.
pub async fn send(client: &Client, writer: u64) {
    client.update(GENERATION, line(writer));
    settle().await;
}

/// Lets every task that can run run. What runs on the blocking pool is not waited for.
pub async fn settle() {
    for _ in 0..64 {
        tokio::task::yield_now().await;
    }
}

/// Waits for `future`. The wall clock only turns a hang into a failure: nothing is ordered by it,
/// and the paused clock cannot do this while a gate holds a blocking thread.
pub async fn within<T>(what: &str, future: impl Future<Output = T>) -> T {
    let (hang_tx, hang_rx) = tokio::sync::oneshot::channel::<()>();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        if done_rx.recv_timeout(Duration::from_secs(20))
            == Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        {
            let _ = hang_tx.send(());
        }
    });
    let out = tokio::select! {
        biased;
        out = future => out,
        _ = hang_rx => panic!("{what} did not come"),
    };
    drop(done_tx);
    out
}

/// The `ACK` the client must get.
pub async fn acked(client: &mut Client) -> i64 {
    within("an ACK", client.expect_ack()).await
}

/// The close the client must get.
pub async fn closed(client: &mut Client, code: u16) {
    within("a close", client.expect_close(code)).await;
}

/// The next message that is already there, read without waiting. Pings are answered and skipped.
pub async fn waiting(client: &mut Client) -> Option<DocOutbound> {
    settle().await;
    loop {
        // In a block: the read holds the client until it is dropped.
        let next = {
            let mut read = pin!(client.next_raw(Duration::from_secs(3600)));
            std::future::poll_fn(|cx| match read.as_mut().poll(cx) {
                Poll::Ready(next) => Poll::Ready(Some(next)),
                Poll::Pending => Poll::Ready(None),
            })
            .await
        };
        match next {
            None | Some(Next::Silent | Next::Gone) => return None,
            Some(Next::Message(DocOutbound::Ping)) => {
                client.pong();
                settle().await;
            }
            Some(Next::Message(message)) => return Some(message),
        }
    }
}

/// Fails when the socket has sent anything.
pub async fn silent(client: &mut Client) {
    if let Some(message) = waiting(client).await {
        panic!("expected nothing yet, got {message:?}");
    }
}

/// Lets `time` pass on the paused clock.
pub async fn pass(time: Duration) {
    settle().await;
    tokio::time::advance(time).await;
    settle().await;
}
