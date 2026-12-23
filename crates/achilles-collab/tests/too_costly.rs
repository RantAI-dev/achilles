#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The work of one document update is bounded. What the socket does when the handler answers that
//! an update is past the bound: the sender gets `update_too_costly` and close `4413`, which counts
//! as a strike like a `4400`, and nobody else notices.

mod support;

use std::any::Any;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::{AccessCheck, DocRole};
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::protocol::ServerFrame;
use achilles_collab::store::RoomStore;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, RootKind, WireUpdate,
};
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::SessionCheck;
use achilles_realtime::registry::{RegistrySettings, SocketRegistry};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use support::{
    Client, EMPTY_STATE_VECTOR, FakeAccess, FakeSessions, FakeStore, GENERATION, Peer, TestHandler,
    connect_socket, issue_ticket, new_session, open_socket,
};
use uuid::Uuid;
use yrs::Doc;

/// Every update that writes with this client id is answered as past the bound.
const COSTLY: u64 = 66;

/// The test handler, with that one more answer.
struct Bounded {
    rules: TestHandler,
    checks: AtomicUsize,
}

impl CompactionExtractor for Bounded {
    fn kind(&self) -> AssetKind {
        self.rules.kind()
    }

    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        self.rules.extract(doc)
    }
}

impl CrdtAssetHandler for Bounded {
    fn limits(&self) -> HandlerLimits {
        self.rules.limits()
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        self.rules.roots()
    }

    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send> {
        self.rules.room_state(doc)
    }

    fn check_update(
        &self,
        doc: &Doc,
        update: &WireUpdate,
        state: &mut (dyn Any + Send),
    ) -> Result<u64, HandlerViolation> {
        self.checks.fetch_add(1, Ordering::SeqCst);
        if update.iter_blocks().any(|block| block.id.client == COSTLY) {
            return Err(HandlerViolation::TooCostly);
        }
        self.rules.check_update(doc, update, state)
    }

    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        self.rules.validate_changes(doc, changes, state)
    }

    fn check_blobs<'a>(
        &'a self,
        org_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        self.rules.check_blobs(org_id, ids)
    }
}

/// The harness of the support module, over `Bounded`.
struct Setup {
    manager: Arc<RoomManager>,
    store: Arc<FakeStore>,
    handler: Arc<Bounded>,
    access: Arc<FakeAccess>,
    sessions: Arc<FakeSessions>,
    registry: Arc<SocketRegistry>,
    tickets: Arc<TicketStore>,
    org: Uuid,
    asset: Uuid,
}

impl Setup {
    fn new() -> Self {
        let handler = Arc::new(Bounded {
            rules: TestHandler::new(),
            checks: AtomicUsize::new(0),
        });
        let store = Arc::new(FakeStore::new());
        let access = Arc::new(FakeAccess::default());
        let sessions = Arc::new(FakeSessions::default());
        let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> = HashMap::from([(
            AssetKind::Doc,
            Arc::clone(&handler) as Arc<dyn CrdtAssetHandler>,
        )]);
        let manager = RoomManager::new(
            CollabConfig::default(),
            Arc::clone(&store) as Arc<dyn RoomStore>,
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
            store,
            handler,
            access,
            sessions,
            registry,
            tickets,
            org: Uuid::now_v7(),
            asset: Uuid::now_v7(),
        }
    }

    fn editor(&self, name: &str) -> SessionContext {
        let session = new_session(self.org);
        self.sessions.add(&session);
        self.access
            .grant(self.asset, &session, DocRole::Editor, name);
        session
    }

    async fn joined(&self, session: &SessionContext) -> Client {
        let mut client = open_socket(
            &self.manager,
            &self.registry,
            &self.tickets,
            session,
            self.asset,
        );
        client.expect_sync().await;
        client
    }

    fn connect(&self) -> Client {
        connect_socket(&self.manager, &self.registry, &self.tickets, self.asset)
    }

    /// Joins, sends one update past the bound and reads its refusal.
    async fn refused(&self, session: &SessionContext) {
        let mut client = self.joined(session).await;
        client.update(GENERATION, costly());
        let code = client.expect_close(4413).await;
        assert_eq!(code.as_deref(), Some("update_too_costly"));
    }

    /// Joins, sends bytes that are no update and reads the `4400`.
    async fn invalid(&self, session: &SessionContext) {
        let mut client = self.joined(session).await;
        client.update(GENERATION, vec![0xFF; 16]);
        client.expect_close(4400).await;
    }

    /// The join of `session` is refused as too many strikes.
    async fn banned(&self, session: &SessionContext) {
        let mut client = self.connect();
        client.auth(&issue_ticket(&self.tickets, session, self.asset));
        client.hello(GENERATION, EMPTY_STATE_VECTOR.to_vec());
        client.expect_close(4429).await;
    }
}

/// An ordinary paragraph, from the client id `Bounded` refuses.
fn costly() -> Vec<u8> {
    Peer::new(COSTLY).paragraph("an ordinary line")
}

#[tokio::test(start_paused = true)]
async fn the_sender_gets_its_code_and_4413_and_the_others_hear_nothing() {
    let setup = Setup::new();
    let ada = setup.editor("Ada");
    let bob = setup.editor("Bob");
    let mut sender = setup.joined(&ada).await;
    let mut other = setup.joined(&bob).await;
    let loads = setup.store.loads();

    sender.update(GENERATION, costly());
    let code = sender.expect_close(4413).await;
    assert_eq!(code.as_deref(), Some("update_too_costly"));
    other.expect_quiet(Duration::from_secs(1)).await;
    assert_eq!(setup.store.append_attempts(), 0, "nothing is stored");

    other.update(GENERATION, Peer::new(2).paragraph("still here"));
    assert_eq!(other.expect_ack().await, 1);
    assert_eq!(setup.store.committed().len(), 1);
    assert_eq!(
        setup.store.loads(),
        loads,
        "nothing was applied, so no reload"
    );
}

#[tokio::test(start_paused = true)]
async fn a_client_of_the_generation_before_a_restore_gets_4409_and_never_4413() {
    let setup = Setup::new();
    let ada = setup.editor("Ada");
    let mut open = setup.joined(&ada).await;
    setup.store.set_generation(GENERATION + 1);
    setup
        .manager
        .close_asset_below(setup.asset, GENERATION + 1)
        .await;
    open.expect_close(4409).await;

    // It comes back with what it wrote for the old generation.
    let mut back = setup.connect();
    back.auth(&issue_ticket(&setup.tickets, &ada, setup.asset));
    back.hello(GENERATION, EMPTY_STATE_VECTOR.to_vec());
    back.update(GENERATION, costly());
    back.expect_close(4409).await;

    // The same from a socket that has joined the room of the new generation.
    let mut late = setup.connect();
    late.auth(&issue_ticket(&setup.tickets, &ada, setup.asset));
    late.hello(GENERATION + 1, EMPTY_STATE_VECTOR.to_vec());
    assert!(matches!(late.frame().await, ServerFrame::Sync { .. }));
    late.update(GENERATION, costly());
    late.expect_close(4409).await;

    assert_eq!(setup.handler.checks.load(Ordering::SeqCst), 0);
    assert_eq!(setup.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn the_third_refusal_within_five_minutes_refuses_joins() {
    let setup = Setup::new();
    let ada = setup.editor("Ada");
    let bob = setup.editor("Bob");
    for _ in 0..3 {
        setup.refused(&ada).await;
    }
    setup.banned(&ada).await;
    drop(setup.joined(&bob).await);
    assert_eq!(setup.store.append_attempts(), 0);

    tokio::time::advance(Duration::from_secs(5 * 60)).await;
    drop(setup.joined(&ada).await);
}

#[tokio::test(start_paused = true)]
async fn refusals_and_invalid_frames_add_up_to_the_same_ban() {
    let setup = Setup::new();
    let ada = setup.editor("Ada");
    setup.invalid(&ada).await;
    setup.refused(&ada).await;
    setup.invalid(&ada).await;
    setup.banned(&ada).await;

    let bob = setup.editor("Bob");
    setup.refused(&bob).await;
    setup.refused(&bob).await;
    setup.invalid(&bob).await;
    setup.banned(&bob).await;
}
