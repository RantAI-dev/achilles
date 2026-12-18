//! The room harness: one `RoomManager` over the fake store, the fake access check and the test
//! handler, with the gateway's registry and ticket store beside it. Sockets are the real
//! `run_document_socket`, driven through the in-memory transport. Written before the build; do not
//! edit to make a test pass.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use achilles_auth::{OrgRole, SessionContext};
use achilles_collab::access::{AccessCheck, DocRole};
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::socket::run_document_socket;
use achilles_collab::store::RoomStore;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtAssetHandler;
use achilles_realtime::BoxFuture;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{SessionCheck, SessionCheckError};
use achilles_realtime::registry::{RegistrySettings, SocketRegistry};
use achilles_realtime::ticket::{TicketScope, TicketSettings, TicketStore};
use uuid::Uuid;

use super::access::FakeAccess;
use super::client::Client;
use super::handler::TestHandler;
use super::store::FakeStore;
use super::transport::pair;

/// The generation of the fake head. The store starts at it, and every frame the tests send carries it.
pub const GENERATION: i64 = 1;
/// The Origin header every ticket is issued for.
pub const ORIGIN: &str = "https://app.achilles.test";
/// The peer address every socket is admitted from.
pub const IP: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
/// The state vector of a client that has no state: a zero client count.
pub const EMPTY_STATE_VECTOR: &[u8] = &[0];

/// The sessions the registry and the room revalidation look up. A revoked session is gone.
#[derive(Default)]
pub struct FakeSessions {
    sessions: Mutex<HashMap<Uuid, SessionContext>>,
    unavailable: AtomicBool,
}

impl FakeSessions {
    /// Makes `session` current.
    pub fn add(&self, session: &SessionContext) {
        self.lock().insert(session.session_id, session.clone());
    }

    /// Makes every session check fail with `Unavailable` while `on` is true.
    pub fn set_unavailable(&self, on: bool) {
        self.unavailable.store(on, Ordering::SeqCst);
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Uuid, SessionContext>> {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl SessionCheck for FakeSessions {
    fn session_by_id(
        &self,
        session_id: Uuid,
    ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
        Box::pin(async move {
            if self.unavailable.load(Ordering::SeqCst) {
                return Err(SessionCheckError::Unavailable);
            }
            self.lock()
                .get(&session_id)
                .cloned()
                .ok_or(SessionCheckError::Inactive)
        })
    }
}

/// A new session of a member of `org`, with fresh ids.
pub fn new_session(org: Uuid) -> SessionContext {
    SessionContext {
        session_id: Uuid::now_v7(),
        user_id: Uuid::now_v7(),
        org_id: org,
        org_role: OrgRole::Member,
    }
}

/// Opens one socket of `asset` on `manager`. The socket is admitted from `IP` and runs until it
/// closes; the returned client holds its ends.
pub fn connect_socket(
    manager: &Arc<RoomManager>,
    registry: &Arc<SocketRegistry>,
    tickets: &Arc<TicketStore>,
    asset: Uuid,
) -> Client {
    let ends = pair();
    let admission = registry.admit(IP).expect("the registry admits the socket");
    let task = tokio::spawn(run_document_socket(
        Arc::clone(manager),
        ends.transport,
        Arc::clone(registry),
        admission,
        Arc::clone(tickets),
        asset,
        ORIGIN.to_owned(),
    ));
    Client::new(ends.inbound, ends.outbound, ends.gate, task)
}

/// A single-use ticket of `session` for `asset`, issued to `tickets`.
pub fn issue_ticket(tickets: &TicketStore, session: &SessionContext, asset: Uuid) -> String {
    let token = Uuid::now_v7().simple().to_string();
    tickets
        .issue_scoped(
            &token,
            session.clone(),
            ORIGIN,
            TicketScope::Document { asset_id: asset },
        )
        .expect("the ticket store has room");
    token
}

/// Opens one socket of `asset` as `session`: auth frame, then HELLO with no state. The caller
/// reads the `SYNC` that answers it.
pub fn open_socket(
    manager: &Arc<RoomManager>,
    registry: &Arc<SocketRegistry>,
    tickets: &Arc<TicketStore>,
    session: &SessionContext,
    asset: Uuid,
) -> Client {
    let client = connect_socket(manager, registry, tickets, asset);
    client.auth(&issue_ticket(tickets, session, asset));
    client.hello(GENERATION, EMPTY_STATE_VECTOR.to_vec());
    client
}

/// The fakes of one test, wired into a room manager.
pub struct Harness {
    pub config: CollabConfig,
    pub manager: Arc<RoomManager>,
    pub store: Arc<FakeStore>,
    pub handler: Arc<TestHandler>,
    pub access: Arc<FakeAccess>,
    pub sessions: Arc<FakeSessions>,
    pub registry: Arc<SocketRegistry>,
    pub tickets: Arc<TicketStore>,
    /// The organization of the default asset.
    pub org: Uuid,
    /// The asset every default socket opens.
    pub asset: Uuid,
}

impl Default for Harness {
    fn default() -> Self {
        Self::with_parts(CollabConfig::default(), TestHandler::new())
    }
}

impl Harness {
    /// The default harness: the plan's limits and the test handler's Docs limits.
    pub fn new() -> Self {
        Self::default()
    }

    /// The harness with `config` and the test handler's Docs limits.
    pub fn with_config(config: CollabConfig) -> Self {
        Self::with_parts(config, TestHandler::new())
    }

    /// The harness with `config` and `handler`.
    pub fn with_parts(config: CollabConfig, handler: TestHandler) -> Self {
        let store = Arc::new(FakeStore::new());
        Self::with_parts_and_store(
            config,
            handler,
            Arc::clone(&store),
            Arc::clone(&store) as Arc<dyn RoomStore>,
        )
    }

    /// The harness with `config`, `handler`, the recording `fake` store and the `appender` the
    /// manager appends through (often a wrapper around `fake`).
    pub fn with_parts_and_store(
        config: CollabConfig,
        handler: TestHandler,
        store: Arc<FakeStore>,
        appender: Arc<dyn RoomStore>,
    ) -> Self {
        let handler = Arc::new(handler);
        let access = Arc::new(FakeAccess::default());
        let sessions = Arc::new(FakeSessions::default());
        let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> = HashMap::from([(
            AssetKind::Doc,
            Arc::clone(&handler) as Arc<dyn CrdtAssetHandler>,
        )]);
        let manager = RoomManager::new(
            config.clone(),
            appender,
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
            config,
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

    /// A new session of `org` that the session check knows and no asset grants.
    pub fn account(&self, org: Uuid) -> SessionContext {
        let session = new_session(org);
        self.sessions.add(&session);
        session
    }

    /// A new member of the default organization, granted `role` on the default asset.
    pub fn member(&self, role: DocRole, name: &str) -> SessionContext {
        self.member_on(self.asset, self.org, role, name)
    }

    /// A new member of `org`, granted `role` on `asset`.
    pub fn member_on(&self, asset: Uuid, org: Uuid, role: DocRole, name: &str) -> SessionContext {
        let session = self.account(org);
        self.access.grant(asset, &session, role, name);
        session
    }

    /// A fresh id for an asset that is not the default one.
    pub fn new_asset(&self) -> Uuid {
        Uuid::now_v7()
    }

    /// A single-use ticket of `session` for `asset`.
    pub fn ticket_for(&self, session: &SessionContext, asset: Uuid) -> String {
        issue_ticket(&self.tickets, session, asset)
    }

    /// A socket to the default asset, not yet authenticated.
    pub fn connect(&self) -> Client {
        self.connect_to(self.asset)
    }

    /// A socket to `asset`, not yet authenticated.
    pub fn connect_to(&self, asset: Uuid) -> Client {
        connect_socket(&self.manager, &self.registry, &self.tickets, asset)
    }

    /// A socket to the default asset that has sent its auth frame and its HELLO with no state.
    /// The caller reads the `SYNC` that answers it.
    pub fn open(&self, session: &SessionContext) -> Client {
        self.open_on(session, self.asset)
    }

    /// A socket to `asset` that has sent its auth frame and its HELLO with no state.
    pub fn open_on(&self, session: &SessionContext, asset: Uuid) -> Client {
        open_socket(&self.manager, &self.registry, &self.tickets, session, asset)
    }

    /// Lets every task that can run run, so the room has handled the frames sent so far.
    pub async fn settle(&self) {
        for _ in 0..64 {
            tokio::task::yield_now().await;
        }
    }
}
