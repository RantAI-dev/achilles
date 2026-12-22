//! Boot-gap socket tests of the revocation tailer: a member live at tailer start is
//! closed by the owed boot recheck, retries after an unavailable or lost first round,
//! a failed first page read runs no recheck, and a hung check in one room does not
//! delay another room's close. Included by `revocation_pg_tests.rs` as its `boot`
//! module; needs `--features pg-tests` and `TEST_DATABASE_URL`.

use std::any::Any;
use std::collections::BTreeSet;

use super::*;

/// The empty generation-1 head every boot-gap socket below starts from.
struct BootStore;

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
struct BootAccess {
    grants: std::sync::Mutex<HashMap<(Uuid, Uuid), DocumentAccess>>,
    calls: AtomicUsize,
    fail_next: AtomicBool,
    panic_next: AtomicBool,
    hold_user: std::sync::Mutex<Option<Uuid>>,
    hold_gate: tokio::sync::watch::Sender<bool>,
}

impl BootAccess {
    fn new() -> Self {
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

    fn grant(&self, asset: Uuid, session: &SessionContext) {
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

    fn revoke(&self, asset: Uuid, user_id: Uuid) {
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
struct BootHandler;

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
struct BootSessions {
    sessions: std::sync::Mutex<HashMap<Uuid, SessionContext>>,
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
struct ChanTransport {
    inbound: mpsc::UnboundedReceiver<DocInbound>,
    outbound: mpsc::UnboundedSender<DocOutbound>,
}

impl DocTransport for ChanTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move { self.inbound.recv().await })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move { self.outbound.send(frame).map_err(|_| TransportClosed) })
    }
}

const ORIGIN: &str = "https://app.achilles.test";

/// A manager over the boot fakes, so a test's socket and the tailer share one room set.
fn boot_manager(access: Arc<BootAccess>, config: CollabConfig) -> Arc<RoomManager> {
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
struct BootMember {
    in_tx: mpsc::UnboundedSender<DocInbound>,
    out_rx: mpsc::UnboundedReceiver<DocOutbound>,
    task: tokio::task::JoinHandle<()>,
    session: SessionContext,
}

impl BootMember {
    fn abort(&mut self) {
        self.task.abort();
    }
}

/// Sessions, tickets and admission for boot-gap sockets.
struct BootNet {
    registry: Arc<achilles_realtime::registry::SocketRegistry>,
    tickets: Arc<achilles_realtime::ticket::TicketStore>,
    sessions: Arc<BootSessions>,
}

impl BootNet {
    fn new() -> Self {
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
    async fn join(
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
async fn boot_synced(member: &mut BootMember) {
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
async fn boot_expect_close(member: &mut BootMember, secs: u64) -> (u16, Option<ServerFrame>) {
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

/// The boot gap end to end: a member is live on a document socket, its grant is
/// deleted, and only then does the tailer start. No outbox row is written for this
/// scenario, so no page can close the member: only the owed boot recheck (`All` on
/// the first polls) can, well before the 60 s revalidation interval would.
#[tokio::test]
async fn a_member_live_at_boot_is_closed_by_the_boot_recheck() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let access = Arc::new(BootAccess::new());
    let manager = boot_manager(Arc::clone(&access), CollabConfig::default());
    let net = BootNet::new();
    let (org, asset) = (Uuid::now_v7(), Uuid::now_v7());
    let mut member = net.join(&manager, &access, org, asset).await;
    boot_synced(&mut member).await;

    access.revoke(asset, member.session.user_id);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tailer = tokio::spawn(run_revocation_tailer(
        pool.clone(),
        Arc::clone(&manager),
        shutdown_rx,
    ));
    let (code, last) = boot_expect_close(&mut member, 15).await;
    assert_eq!(code, 4403, "the revoked member is closed 4403");
    assert!(
        matches!(last, Some(ServerFrame::Error { .. })),
        "an ERROR frame precedes the close, got {last:?}"
    );
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(10), tailer).await;
    member.abort();
    db.finish().await;
}

/// Which one-shot access fault the retry tests arm before the tailer starts.
enum FlakyOnce {
    Unavailable,
    Panic,
}

/// A live member whose first boot-recheck access check fails once (unavailable, or a
/// panicking check task losing the round): the member stays, the scope stays owed,
/// and a later poll's recheck closes it — the close is impossible by the 60 s
/// interval within the bound, so it proves the retry.
async fn boot_close_after_flaky_check(flaky: FlakyOnce) {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let access = Arc::new(BootAccess::new());
    let manager = boot_manager(Arc::clone(&access), CollabConfig::default());
    let net = BootNet::new();
    let (org, asset) = (Uuid::now_v7(), Uuid::now_v7());
    let mut member = net.join(&manager, &access, org, asset).await;
    boot_synced(&mut member).await;

    access.revoke(asset, member.session.user_id);
    match flaky {
        FlakyOnce::Unavailable => access.fail_next.store(true, Ordering::SeqCst),
        FlakyOnce::Panic => access.panic_next.store(true, Ordering::SeqCst),
    }
    let calls_before = access.calls.load(Ordering::SeqCst);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tailer = tokio::spawn(run_revocation_tailer(
        pool.clone(),
        Arc::clone(&manager),
        shutdown_rx,
    ));
    let (code, last) = boot_expect_close(&mut member, 15).await;
    assert_eq!(code, 4403, "the retry closes the member 4403");
    assert!(
        matches!(last, Some(ServerFrame::Error { .. })),
        "an ERROR frame precedes the close, got {last:?}"
    );
    assert!(
        access.calls.load(Ordering::SeqCst) - calls_before >= 2,
        "the failed check was retried on a later poll"
    );
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(10), tailer).await;
    member.abort();
    db.finish().await;
}

#[tokio::test]
async fn a_member_whose_first_boot_check_is_unavailable_is_closed_on_retry() {
    boot_close_after_flaky_check(FlakyOnce::Unavailable).await;
}

#[tokio::test]
async fn a_member_whose_first_boot_round_is_lost_is_closed_on_retry() {
    boot_close_after_flaky_check(FlakyOnce::Panic).await;
}

/// A poll whose first page read fails runs no recheck at all — not even the owed boot
/// recheck — and its error keeps the debt with the caller: the live member is not
/// closed by the failed poll.
#[tokio::test]
async fn a_failed_first_page_read_runs_no_recheck() {
    let db = TestDb::new().await;
    let access = Arc::new(BootAccess::new());
    let manager = boot_manager(Arc::clone(&access), CollabConfig::default());
    let net = BootNet::new();
    let (org, asset) = (Uuid::now_v7(), Uuid::now_v7());
    let mut member = net.join(&manager, &access, org, asset).await;
    boot_synced(&mut member).await;
    access.revoke(asset, member.session.user_id);

    let dead = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://achilles:achilles@127.0.0.1:1/achilles_test")
        .expect("a lazy pool to a dead port");
    let result = poll_once(
        dead,
        Arc::clone(&manager),
        RevocationProgress::boot(100),
        vec![RecheckScope::All],
    )
    .await;
    assert!(result.is_err(), "the dead pool fails the first page read");

    // Bounded window: any frame here (above all a close) means a recheck ran. The
    // 60 s interval cannot fire inside it, so silence is the deterministic outcome.
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, member.out_rx.recv()).await {
            Ok(Some(DocOutbound::Ping)) => {
                let _ = member.in_tx.send(DocInbound::Pong);
            }
            Ok(Some(frame)) => panic!("a recheck ran on the failed poll: {frame:?}"),
            Ok(None) => panic!("the socket ended during the failed poll"),
            Err(_) => break,
        }
    }
    member.abort();
    db.finish().await;
}

/// Batching: one page carrying a scope whose check hangs and a scope whose member is
/// revoked closes the revoked member while the hung check is still held — the scopes
/// run together, not one after another.
#[tokio::test]
async fn a_hung_check_in_one_room_does_not_delay_another_rooms_close() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let access = Arc::new(BootAccess::new());
    let config = CollabConfig {
        store_timeout: Duration::from_secs(30),
        ..CollabConfig::default()
    };
    let manager = boot_manager(Arc::clone(&access), config);
    let net = BootNet::new();
    let (org_a, asset_a, org_b, asset_b) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let mut member_a = net.join(&manager, &access, org_a, asset_a).await;
    boot_synced(&mut member_a).await;
    let mut member_b = net.join(&manager, &access, org_b, asset_b).await;
    boot_synced(&mut member_b).await;

    // Boot progress before the rows, then A's row first (lower tx_id): a sequential
    // recheck would hang on A's held check before ever reaching B's scope.
    let progress = RevocationProgress::boot(frontier_of(&pool).await);
    let mut plain = pool.acquire().await.unwrap();
    insert_revoked(
        &mut plain,
        org_a,
        revoked_payload(
            org_a,
            "principal",
            "asset",
            asset_a,
            member_a.session.user_id,
        ),
    )
    .await;
    insert_revoked(
        &mut plain,
        org_b,
        revoked_payload(
            org_b,
            "principal",
            "asset",
            asset_b,
            member_b.session.user_id,
        ),
    )
    .await;
    drop(plain);
    access.revoke(asset_b, member_b.session.user_id);
    *access.hold_user.lock().unwrap() = Some(member_a.session.user_id);
    let _ = access.hold_gate.send(false);

    let poll_task = tokio::spawn(poll_once(
        pool.clone(),
        Arc::clone(&manager),
        progress,
        Vec::new(),
    ));
    let (code, last) = boot_expect_close(&mut member_b, 10).await;
    assert_eq!(code, 4403, "B closed while A's check was still held");
    assert!(
        matches!(last, Some(ServerFrame::Error { .. })),
        "an ERROR frame precedes the close, got {last:?}"
    );

    let _ = access.hold_gate.send(true);
    let (_progress, owed) = tokio::time::timeout(Duration::from_secs(10), poll_task)
        .await
        .expect("the poll finishes once the held check answers")
        .expect("the poll task finishes")
        .expect("the poll succeeds");
    assert!(owed.is_empty(), "both scopes finished: {owed:?}");
    if let Ok(DocOutbound::Close { .. }) = member_a.out_rx.try_recv() {
        panic!("A kept its grant and must stay connected");
    }
    member_a.abort();
    member_b.abort();
    db.finish().await;
}
