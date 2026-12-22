//! Test doubles for a live document socket and the test database, shared by the PostgreSQL tests of
//! the revocation tailer and of the restore route.

use std::any::Any;
use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::{OrgRole, SessionContext};
use achilles_collab::access::{AccessCheck, AccessError, DocRole, DocumentAccess};
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::protocol::{
    ClientFrame, ServerFrame, decode_server_frame, encode_client_frame,
};
use achilles_collab::socket::run_document_socket;
use achilles_collab::store::RoomStore;
use achilles_collab::transport::{
    BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed,
};
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, Changes, CompactOutcome, CompactionExtractor, CrdtAssetHandler, CrdtError,
    DocState, ExtractError, ExtractedContent, HandlerLimits, HandlerViolation, RootKind, UpdateAck,
    WireUpdate,
};
use achilles_realtime::BoxFuture as RealtimeBoxFuture;
use achilles_realtime::gateway::{SessionCheck, SessionCheckError};
use serde_json::json;
use tokio::sync::mpsc;
use uuid::Uuid;

#[path = "../../../achilles-perm/tests/support/pg.rs"]
pub(super) mod pg;

/// The empty generation-1 head every boot-gap socket below starts from.
pub(super) struct BootStore;

impl RoomStore for BootStore {
    fn load_state(
        &self,
        _org_id: Uuid,
        _asset_id: Uuid,
    ) -> BoxFuture<'_, Result<DocState, CrdtError>> {
        Box::pin(async {
            Ok(DocState {
                generation: 1,
                last_seq: 0,
                compacted_seq: 0,
                current_snapshot_id: None,
                snapshot: None,
                updates: Vec::new(),
            })
        })
    }

    fn append_updates<'a>(
        &'a self,
        _org_id: Uuid,
        _asset_id: Uuid,
        _expected_generation: i64,
        _updates: &'a [&'a [u8]],
    ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
        Box::pin(async {
            Ok(UpdateAck {
                generation: 1,
                first_seq: 1,
                last_seq: 0,
            })
        })
    }

    fn checkpoint(&self, _asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>> {
        Box::pin(async { Ok(CompactOutcome::NothingToDo) })
    }
}

/// Grants keyed by (asset, user); revoking removes the grant, as the delete commit
/// does. One-shot faults for the retry tests: the next check can be unavailable, can
/// panic (a lost round), or can hold one chosen user on a gate (a hung check).
pub(super) struct BootAccess {
    pub(super) grants: std::sync::Mutex<HashMap<(Uuid, Uuid), DocumentAccess>>,
    pub(super) calls: AtomicUsize,
    pub(super) fail_next: AtomicBool,
    pub(super) panic_next: AtomicBool,
    pub(super) hold_user: std::sync::Mutex<Option<Uuid>>,
    pub(super) hold_gate: tokio::sync::watch::Sender<bool>,
}

impl BootAccess {
    pub(super) fn new() -> Self {
        let (hold_gate, _) = tokio::sync::watch::channel(true);
        Self {
            grants: std::sync::Mutex::new(HashMap::new()),
            calls: AtomicUsize::new(0),
            fail_next: AtomicBool::new(false),
            panic_next: AtomicBool::new(false),
            hold_user: std::sync::Mutex::new(None),
            hold_gate,
        }
    }

    pub(super) fn grant(&self, asset: Uuid, session: &SessionContext) {
        self.grants.lock().unwrap().insert(
            (asset, session.user_id),
            DocumentAccess {
                org_id: session.org_id,
                kind: AssetKind::Doc,
                role: DocRole::Editor,
                display_name: "Ada".to_owned(),
            },
        );
    }

    pub(super) fn revoke(&self, asset: Uuid, user_id: Uuid) {
        self.grants.lock().unwrap().remove(&(asset, user_id));
    }
}

impl AccessCheck for BootAccess {
    fn document<'a>(
        &'a self,
        session: &'a SessionContext,
        asset_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.panic_next.swap(false, Ordering::SeqCst) {
                panic!("scripted access panic");
            }
            if self.fail_next.swap(false, Ordering::SeqCst) {
                return Err(AccessError::Unavailable);
            }
            if *self.hold_user.lock().unwrap() == Some(session.user_id) {
                let mut gate = self.hold_gate.subscribe();
                let _ = gate.wait_for(|open| *open).await;
            }
            Ok(self
                .grants
                .lock()
                .unwrap()
                .get(&(asset_id, session.user_id))
                .cloned())
        })
    }
}

/// The smallest handler a joined socket needs: one `default` root, everything accepted.
pub(super) struct BootHandler;

impl CompactionExtractor for BootHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    fn extract(&self, _doc: &yrs::Doc) -> Result<ExtractedContent, ExtractError> {
        Ok(ExtractedContent::default())
    }
}

impl CrdtAssetHandler for BootHandler {
    fn limits(&self) -> HandlerLimits {
        HandlerLimits {
            max_update_bytes: 1_048_576,
            max_document_bytes: 8_388_608,
        }
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        &[("default", RootKind::XmlFragment)]
    }

    fn room_state(&self, _doc: &yrs::Doc) -> Box<dyn Any + Send> {
        Box::new(())
    }

    fn check_update(
        &self,
        _doc: &yrs::Doc,
        _update: &WireUpdate,
        _state: &mut (dyn Any + Send),
    ) -> Result<(), HandlerViolation> {
        Ok(())
    }

    fn validate_changes(
        &self,
        _doc: &yrs::Doc,
        _changes: &Changes,
        _state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        Ok(BTreeSet::new())
    }

    fn check_blobs<'a>(
        &'a self,
        _org_id: Uuid,
        _ids: &'a BTreeSet<Uuid>,
    ) -> achilles_crdt::BoxFuture<'a, Result<(), BlobCheckError>> {
        Box::pin(async { Ok(()) })
    }
}

#[derive(Default)]
pub(super) struct BootSessions {
    pub(super) sessions: std::sync::Mutex<HashMap<Uuid, SessionContext>>,
}

impl SessionCheck for BootSessions {
    fn session_by_id(
        &self,
        session_id: Uuid,
    ) -> RealtimeBoxFuture<'_, Result<SessionContext, SessionCheckError>> {
        Box::pin(async move {
            self.sessions
                .lock()
                .unwrap()
                .get(&session_id)
                .cloned()
                .ok_or(SessionCheckError::Inactive)
        })
    }
}

/// The socket's end of an in-memory pair; the test holds the other ends.
pub(super) struct ChanTransport {
    pub(super) inbound: mpsc::UnboundedReceiver<DocInbound>,
    pub(super) outbound: mpsc::UnboundedSender<DocOutbound>,
}

impl DocTransport for ChanTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move { self.inbound.recv().await })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move { self.outbound.send(frame).map_err(|_| TransportClosed) })
    }
}

pub(super) const ORIGIN: &str = "https://app.achilles.test";

/// A manager over the boot fakes, so a test's socket and the tailer share one room set.
pub(super) fn boot_manager(access: Arc<BootAccess>, config: CollabConfig) -> Arc<RoomManager> {
    RoomManager::new(
        config,
        Arc::new(BootStore),
        access as Arc<dyn AccessCheck>,
        HashMap::from([(
            AssetKind::Doc,
            Arc::new(BootHandler) as Arc<dyn CrdtAssetHandler>,
        )]),
    )
}

/// One live document socket: the test end of its transport plus the socket task.
pub(super) struct BootMember {
    pub(super) in_tx: mpsc::UnboundedSender<DocInbound>,
    pub(super) out_rx: mpsc::UnboundedReceiver<DocOutbound>,
    pub(super) task: tokio::task::JoinHandle<()>,
    pub(super) session: SessionContext,
}

impl BootMember {
    pub(super) fn abort(&mut self) {
        self.task.abort();
    }
}

/// Sessions, tickets and admission for boot-gap sockets.
pub(super) struct BootNet {
    pub(super) registry: Arc<achilles_realtime::registry::SocketRegistry>,
    pub(super) tickets: Arc<achilles_realtime::ticket::TicketStore>,
    pub(super) sessions: Arc<BootSessions>,
}

impl BootNet {
    pub(super) fn new() -> Self {
        use achilles_realtime::clock::SystemClock;
        use achilles_realtime::registry::RegistrySettings;
        use achilles_realtime::ticket::{TicketSettings, TicketStore};

        let sessions = Arc::new(BootSessions::default());
        Self {
            registry: achilles_realtime::registry::SocketRegistry::new(
                RegistrySettings::default(),
                Arc::clone(&sessions) as Arc<dyn SessionCheck>,
            ),
            tickets: Arc::new(TicketStore::new(
                Arc::new(SystemClock),
                TicketSettings::default(),
            )),
            sessions,
        }
    }

    /// Grants `session` editor on `asset` and joins its socket live. The caller reads
    /// SYNC with `boot_synced` before treating the member as live.
    pub(super) async fn join(
        &self,
        manager: &Arc<RoomManager>,
        access: &BootAccess,
        org: Uuid,
        asset: Uuid,
    ) -> BootMember {
        use achilles_realtime::ticket::TicketScope;

        let session = SessionContext {
            session_id: Uuid::now_v7(),
            user_id: Uuid::now_v7(),
            org_id: org,
            org_role: OrgRole::Member,
        };
        access.grant(asset, &session);
        self.sessions
            .sessions
            .lock()
            .unwrap()
            .insert(session.session_id, session.clone());
        let token = Uuid::now_v7().simple().to_string();
        self.tickets
            .issue_scoped(
                &token,
                session.clone(),
                ORIGIN,
                TicketScope::Document { asset_id: asset },
            )
            .expect("the ticket store has room");
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let admission = self
            .registry
            .admit(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)))
            .expect("the registry admits the socket");
        let task = tokio::spawn(run_document_socket(
            Arc::clone(manager),
            ChanTransport {
                inbound: in_rx,
                outbound: out_tx,
            },
            Arc::clone(&self.registry),
            admission,
            Arc::clone(&self.tickets),
            asset,
            ORIGIN.to_owned(),
        ));
        in_tx
            .send(DocInbound::Text(
                json!({ "type": "auth", "ticket": token }).to_string(),
            ))
            .unwrap();
        in_tx
            .send(DocInbound::Binary(encode_client_frame(
                &ClientFrame::Hello {
                    generation: 1,
                    state_vector: vec![0],
                },
            )))
            .unwrap();
        BootMember {
            in_tx,
            out_rx,
            task,
            session,
        }
    }
}

/// Reads until the socket's SYNC frame proves the join stuck.
pub(super) async fn boot_synced(member: &mut BootMember) {
    loop {
        match tokio::time::timeout(Duration::from_secs(15), member.out_rx.recv()).await {
            Ok(Some(DocOutbound::Binary(bytes))) => {
                if matches!(decode_server_frame(&bytes), Ok(ServerFrame::Sync { .. })) {
                    return;
                }
            }
            Ok(Some(DocOutbound::Ping)) => {
                let _ = member.in_tx.send(DocInbound::Pong);
            }
            Ok(Some(_)) => {}
            Ok(None) => panic!("the socket ended before SYNC"),
            Err(_) => panic!("no SYNC within 15s"),
        }
    }
}

/// Reads until the socket closes, returning its code and the last frame before it.
pub(super) async fn boot_expect_close(
    member: &mut BootMember,
    secs: u64,
) -> (u16, Option<ServerFrame>) {
    let deadline = std::time::Instant::now() + Duration::from_secs(secs);
    let mut last_frame: Option<ServerFrame> = None;
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "no close within {secs}s; last frame {last_frame:?}"
        );
        match tokio::time::timeout(remaining, member.out_rx.recv()).await {
            Ok(Some(DocOutbound::Binary(bytes))) => {
                last_frame = Some(decode_server_frame(&bytes).expect("a valid server frame"));
            }
            Ok(Some(DocOutbound::Ping)) => {
                let _ = member.in_tx.send(DocInbound::Pong);
            }
            Ok(Some(DocOutbound::Close { code, .. })) => return (code, last_frame),
            Ok(Some(_)) => {}
            Ok(None) => panic!("the socket ended without a close frame"),
            Err(_) => panic!("no close within {secs}s; last frame {last_frame:?}"),
        }
    }
}
