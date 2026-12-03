#![allow(
    dead_code,
    reason = "each test file uses a different part of the harness"
)]
//! The in-process harness for the W1-6 gateway acceptance tests: a channel transport, a fake session
//! check, a fake presence visibility and short timings. Written by the lead before the build; do not
//! edit to make the tests pass.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{OrgRole, SessionContext};
use achilles_realtime::BoxFuture;
use achilles_realtime::bus::{BroadcastBus, RealtimeBus};
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    AdmitError, Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError,
    SocketContext, VisibilityError,
};
use achilles_realtime::socket::{Inbound, Outbound, Transport, TransportClosed};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use uuid::Uuid;

pub const WEB: &str = "http://web.allowed.test";
pub const IP: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
/// How long a test waits for a frame that must arrive.
pub const WAIT: Duration = Duration::from_secs(2);

/// Short timings so every behaviour runs in well under a second; caps stay at production values
/// unless a test lowers them.
pub fn fast() -> GatewaySettings {
    GatewaySettings {
        auth_timeout: Duration::from_millis(300),
        ping_interval: Duration::from_millis(100),
        idle_timeout: Duration::from_millis(600),
        revalidate_interval: Duration::from_millis(200),
        write_timeout: Duration::from_millis(300),
        close_budget: Duration::from_millis(200),
        offline_grace: Duration::from_millis(300),
        ..GatewaySettings::default()
    }
}

#[derive(Default)]
pub struct FakeSessions {
    sessions: Mutex<HashMap<Uuid, SessionContext>>,
    pub unavailable: AtomicBool,
}

impl FakeSessions {
    pub fn add(&self, session: &SessionContext) {
        self.sessions
            .lock()
            .unwrap()
            .insert(session.session_id, session.clone());
    }
    pub fn revoke(&self, session_id: Uuid) {
        self.sessions.lock().unwrap().remove(&session_id);
    }
    pub fn set_role(&self, session_id: Uuid, role: OrgRole) {
        if let Some(s) = self.sessions.lock().unwrap().get_mut(&session_id) {
            s.org_role = role;
        }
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
            self.sessions
                .lock()
                .unwrap()
                .get(&session_id)
                .cloned()
                .ok_or(SessionCheckError::Inactive)
        })
    }
}

/// Members of one org see each other; a guest sees only themself; `hidden` users are seen by nobody
/// but themselves; `failing` makes every call an error.
#[derive(Default)]
pub struct FakeVisibility {
    orgs: Mutex<HashMap<Uuid, Uuid>>,
    pub hidden: Mutex<HashSet<Uuid>>,
    pub failing: AtomicBool,
}

impl FakeVisibility {
    pub fn member(&self, user_id: Uuid, org_id: Uuid) {
        self.orgs.lock().unwrap().insert(user_id, org_id);
    }
}

impl PresenceVisibility for FakeVisibility {
    fn visible<'a>(
        &'a self,
        viewer: &'a SessionContext,
        targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async move {
            if self.failing.load(Ordering::SeqCst) {
                return Err(VisibilityError);
            }
            let orgs = self.orgs.lock().unwrap();
            let hidden = self.hidden.lock().unwrap();
            Ok(targets
                .iter()
                .copied()
                .filter(|t| {
                    *t == viewer.user_id
                        || (viewer.org_role != OrgRole::Guest
                            && !hidden.contains(t)
                            && orgs.get(t) == Some(&viewer.org_id))
                })
                .collect())
        })
    }
}

/// A transport over two unbounded channels. `gate` false makes every write wait until it is true
/// again, which is how a test stalls the peer. Like a browser, it answers a server Ping with a Pong
/// unless the test turned `auto_pong` off; it holds only a weak sender for that, so a client that
/// hangs up still ends the inbound side.
pub struct ChanTransport {
    inbound: mpsc::UnboundedReceiver<Inbound>,
    outbound: mpsc::UnboundedSender<Outbound>,
    gate: watch::Receiver<bool>,
    pong: mpsc::WeakUnboundedSender<Inbound>,
    auto_pong: Arc<AtomicBool>,
}

impl Transport for ChanTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>> {
        Box::pin(async move { self.inbound.recv().await })
    }
    fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move {
            if self.gate.wait_for(|open| *open).await.is_err() {
                return Err(TransportClosed);
            }
            let is_ping = matches!(frame, Outbound::Ping);
            self.outbound.send(frame).map_err(|_| TransportClosed)?;
            if is_ping
                && self.auto_pong.load(Ordering::SeqCst)
                && let Some(tx) = self.pong.upgrade()
            {
                let _ = tx.send(Inbound::Pong);
            }
            Ok(())
        })
    }
}

pub struct Client {
    tx: Option<mpsc::UnboundedSender<Inbound>>,
    rx: mpsc::UnboundedReceiver<Outbound>,
    gate: watch::Sender<bool>,
    auto_pong: Arc<AtomicBool>,
    pub task: JoinHandle<()>,
    /// Server Pings seen so far.
    pub pings: usize,
}

/// What the client saw at the end of a socket.
#[derive(Debug, PartialEq, Eq)]
pub enum End {
    Closed(u16),
    /// The transport was dropped without a Close frame.
    Dropped,
}

impl Client {
    pub fn send(&self, frame: Inbound) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(frame);
        }
    }
    pub fn send_json(&self, value: Value) {
        self.send(Inbound::Text(value.to_string()));
    }
    /// Drops the inbound side: the server sees the peer go away.
    pub fn hang_up(&mut self) {
        self.tx = None;
    }
    /// Stops answering server Pings, as a vanished peer would.
    pub fn stop_answering_pings(&self) {
        self.auto_pong.store(false, Ordering::SeqCst);
    }
    pub fn stall_writes(&self, stalled: bool) {
        let _ = self.gate.send(!stalled);
    }

    async fn next_outbound(&mut self, within: Duration) -> Option<Option<Outbound>> {
        // One deadline for the whole wait: server Pings must not extend it.
        let deadline = tokio::time::Instant::now() + within;
        loop {
            match tokio::time::timeout_at(deadline, self.rx.recv()).await {
                Err(_) => return None,
                Ok(Some(Outbound::Ping)) => self.pings += 1,
                Ok(other) => return Some(other),
            }
        }
    }

    /// The next text frame within `within`, or `None`. Panics on a close or a dropped transport.
    pub async fn frame_within(&mut self, within: Duration) -> Option<Value> {
        match self.next_outbound(within).await? {
            Some(Outbound::Text(text)) => Some(serde_json::from_str(&text).unwrap()),
            other => panic!("expected a text frame, got {other:?}"),
        }
    }

    pub async fn frame(&mut self) -> Value {
        self.frame_within(WAIT)
            .await
            .expect("no frame within the wait")
    }

    /// Reads until the socket ends and returns the text frames seen on the way and how it ended.
    pub async fn end(&mut self) -> (Vec<Value>, End) {
        let mut frames = Vec::new();
        loop {
            match self.next_outbound(WAIT).await {
                None => panic!("socket still open after the wait; frames so far {frames:?}"),
                Some(Some(Outbound::Text(text))) => {
                    frames.push(serde_json::from_str(&text).unwrap())
                }
                Some(Some(Outbound::Close { code, .. })) => return (frames, End::Closed(code)),
                Some(Some(Outbound::Ping)) => unreachable!(),
                Some(None) => return (frames, End::Dropped),
            }
        }
    }

    /// Expects one `error` frame with `code`, then a Close with `close`, and nothing in between.
    pub async fn expect_error_close(&mut self, code: &str, close: u16) {
        let (frames, end) = self.end().await;
        assert_eq!(end, End::Closed(close), "frames before the end: {frames:?}");
        let last = frames.last().expect("an error frame before the close");
        assert_eq!(last["type"], "error", "{frames:?}");
        assert_eq!(last["error"]["code"], code, "{frames:?}");
        assert_eq!(last["error"]["requestId"], "req-test");
        assert!(
            last["error"]["message"]
                .as_str()
                .is_some_and(|m| !m.is_empty())
        );
    }

    pub async fn watch(&mut self, ids: &[Uuid]) -> Vec<(Uuid, String)> {
        let ids: Vec<String> = ids.iter().map(ToString::to_string).collect();
        self.send_json(json!({"type": "presence.watch", "userIds": ids}));
        loop {
            let frame = self.frame().await;
            if frame["type"] == "presence.snapshot" {
                return frame["users"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|u| {
                        (
                            u["userId"].as_str().unwrap().parse().unwrap(),
                            u["status"].as_str().unwrap().to_owned(),
                        )
                    })
                    .collect();
            }
        }
    }
}

pub struct World {
    pub gateway: Arc<Gateway>,
    pub tickets: Arc<TicketStore>,
    pub sessions: Arc<FakeSessions>,
    pub visibility: Arc<FakeVisibility>,
    pub bus: Arc<BroadcastBus>,
}

impl World {
    pub fn new(settings: GatewaySettings) -> Self {
        let tickets = Arc::new(TicketStore::new(
            Arc::new(SystemClock),
            TicketSettings {
                ttl: Duration::from_secs(30),
                per_session: 8,
                capacity: 100_000,
            },
        ));
        let sessions = Arc::new(FakeSessions::default());
        let visibility = Arc::new(FakeVisibility::default());
        let bus = Arc::new(BroadcastBus::new(256));
        let gateway = Gateway::new(
            settings,
            tickets.clone(),
            sessions.clone(),
            visibility.clone(),
            bus.clone() as Arc<dyn RealtimeBus>,
        );
        Self {
            gateway,
            tickets,
            sessions,
            visibility,
            bus,
        }
    }

    /// A new user with an active session in `org_id`.
    pub fn user(&self, org_id: Uuid, role: OrgRole) -> SessionContext {
        let session = SessionContext {
            session_id: Uuid::now_v7(),
            user_id: Uuid::now_v7(),
            org_id,
            org_role: role,
        };
        self.sessions.add(&session);
        self.visibility.member(session.user_id, org_id);
        session
    }

    /// A second active session for the same user and org.
    pub fn another_session(&self, of: &SessionContext) -> SessionContext {
        let session = SessionContext {
            session_id: Uuid::now_v7(),
            ..of.clone()
        };
        self.sessions.add(&session);
        session
    }

    pub fn ticket(&self, session: &SessionContext) -> String {
        let token = achilles_auth::new_token();
        self.tickets.issue(&token, session.clone(), WEB).unwrap();
        token
    }

    pub fn open_from(&self, ip: IpAddr) -> Result<Client, AdmitError> {
        let admission = self.gateway.admit(ip)?;
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let (gate_tx, gate_rx) = watch::channel(true);
        let auto_pong = Arc::new(AtomicBool::new(true));
        let transport = ChanTransport {
            inbound: in_rx,
            outbound: out_tx,
            gate: gate_rx,
            pong: in_tx.downgrade(),
            auto_pong: auto_pong.clone(),
        };
        let ctx = SocketContext {
            ip,
            origin: WEB.to_owned(),
            request_id: "req-test".to_owned(),
        };
        let task = tokio::spawn(self.gateway.clone().run(admission, transport, ctx));
        Ok(Client {
            tx: Some(in_tx),
            rx: out_rx,
            gate: gate_tx,
            auto_pong,
            task,
            pings: 0,
        })
    }

    pub fn open(&self) -> Client {
        self.open_from(IP).unwrap()
    }

    /// A socket authenticated as `session`, with its `ready` frame checked and consumed.
    pub async fn connect(&self, session: &SessionContext) -> Client {
        let mut client = self.open();
        client.send_json(json!({"type": "auth", "ticket": self.ticket(session)}));
        let ready = client.frame().await;
        assert_eq!(
            ready,
            json!({"type": "ready", "userId": session.user_id.to_string(), "orgId": session.org_id.to_string()})
        );
        client
    }
}
