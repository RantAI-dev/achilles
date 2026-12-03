//! WebSocket gateway admission, socket registry, fan-out entry points, and graceful shutdown.

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use achilles_auth::SessionContext;
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::BoxFuture;
use crate::bus::{BusMessage, RealtimeBus, Topic};
use crate::presence::PresenceTracker;
use crate::protocol::{Event, PresenceStatus};
use crate::socket::{self, Transport};
use crate::ticket::TicketStore;

/// Failure returned by [`SessionCheck::session_by_id`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionCheckError {
    /// The session does not exist, was revoked, or expired.
    Inactive,
    /// The session store is temporarily unreachable.
    Unavailable,
}

/// Validates a session without updating `last_seen_at` (behaviours 13 and 33).
pub trait SessionCheck: Send + Sync {
    /// Looks up the active session for `session_id`.
    fn session_by_id(
        &self,
        session_id: Uuid,
    ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>>;
}

/// Failure returned by [`PresenceVisibility::visible`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VisibilityError;

/// Determines which target users a viewer may watch (behaviours 23, 25, 27, 33).
pub trait PresenceVisibility: Send + Sync {
    /// Returns the subset of `targets` that `viewer` is permitted to see.
    fn visible<'a>(
        &'a self,
        viewer: &'a SessionContext,
        targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>>;
}

/// Timings and capacity limits for [`Gateway`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewaySettings {
    pub auth_timeout: Duration,
    pub ping_interval: Duration,
    pub idle_timeout: Duration,
    pub revalidate_interval: Duration,
    pub write_timeout: Duration,
    pub close_budget: Duration,
    pub offline_grace: Duration,
    pub max_pending: usize,
    pub max_pending_per_ip: usize,
    pub max_sockets_per_user: usize,
    pub queue_capacity: usize,
    pub rate_window: Duration,
    pub rate_max_frames: usize,
    /// The longest a session check or a visibility query may take. A slower answer counts as
    /// unavailable, so the socket's ping and idle timers are never held up for longer than this.
    pub dependency_timeout: Duration,
}

impl Default for GatewaySettings {
    fn default() -> Self {
        Self {
            auth_timeout: Duration::from_secs(5),
            ping_interval: Duration::from_secs(25),
            idle_timeout: Duration::from_secs(60),
            revalidate_interval: Duration::from_secs(60),
            write_timeout: Duration::from_secs(10),
            close_budget: Duration::from_secs(1),
            offline_grace: Duration::from_secs(5),
            max_pending: 1_000,
            max_pending_per_ip: 20,
            max_sockets_per_user: 10,
            queue_capacity: 128,
            rate_window: Duration::from_secs(10),
            rate_max_frames: 30,
            dependency_timeout: Duration::from_secs(5),
        }
    }
}

/// Request metadata captured at HTTP upgrade time.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SocketContext {
    pub ip: IpAddr,
    pub origin: String,
    pub request_id: String,
}

/// Why [`Gateway::admit`] refused an upgrade before 101 Switching Protocols.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdmitError {
    /// Too many sockets are currently waiting for their `auth` frame (overall or from this IP).
    Busy,
    /// The gateway is shutting down.
    ShuttingDown,
}

struct AdmissionState {
    shutting_down: bool,
    pending_total: usize,
    pending_by_ip: HashMap<IpAddr, usize>,
    active_count: usize,
}

struct ActiveSocket {
    session_id: Uuid,
    user_id: Uuid,
    org_id: Uuid,
    disconnect: watch::Sender<bool>,
}

struct RegistryState {
    next_id: u64,
    sockets: HashMap<u64, ActiveSocket>,
    by_user: HashMap<Uuid, usize>,
}

/// RAII token returned by [`Gateway::admit`].
///
/// Tracks two lifetimes: the pre-auth waiting slot (released once `ready` or on drop) and the
/// active count awaited by [`Gateway::shutdown`] (held until [`Gateway::run`] exits or this token
/// is dropped).
pub struct Admission {
    gateway: Arc<Gateway>,
    ip: IpAddr,
    waiting_held: bool,
}

impl Admission {
    pub(crate) fn release_waiting(&mut self) {
        if self.waiting_held {
            self.waiting_held = false;
            self.gateway.decrement_waiting(self.ip);
        }
    }
}

impl Drop for Admission {
    fn drop(&mut self) {
        self.gateway.finish_admission(self.ip, self.waiting_held);
        self.waiting_held = false;
    }
}

pub(crate) struct ClaimedSlot {
    gateway: Arc<Gateway>,
    id: u64,
    user_id: Uuid,
}

impl ClaimedSlot {
    pub(crate) fn update_org_and_is_disconnected(&self, org_id: Uuid) -> bool {
        self.gateway.update_claimed_org(self.id, org_id)
    }
}

impl Drop for ClaimedSlot {
    fn drop(&mut self) {
        self.gateway.release_user_slot(self.id, self.user_id);
    }
}

/// Coordinates WebSocket admission, socket execution, fan-out, presence, and shutdown.
pub struct Gateway {
    pub(crate) settings: GatewaySettings,
    pub(crate) tickets: Arc<TicketStore>,
    pub(crate) sessions: Arc<dyn SessionCheck>,
    pub(crate) visibility: Arc<dyn PresenceVisibility>,
    pub(crate) bus: Arc<dyn RealtimeBus>,
    pub(crate) presence: Arc<PresenceTracker>,
    admission: Mutex<AdmissionState>,
    registry: Mutex<RegistryState>,
    shutdown_tx: watch::Sender<bool>,
    all_done: Notify,
}

impl Gateway {
    /// Creates a new gateway instance with the given dependencies and settings.
    #[must_use]
    pub fn new(
        settings: GatewaySettings,
        tickets: Arc<TicketStore>,
        sessions: Arc<dyn SessionCheck>,
        visibility: Arc<dyn PresenceVisibility>,
        bus: Arc<dyn RealtimeBus>,
    ) -> Arc<Self> {
        let (shutdown_tx, _) = watch::channel(false);
        Arc::new(Self {
            settings,
            tickets,
            sessions,
            visibility,
            bus,
            presence: Arc::new(PresenceTracker::new()),
            admission: Mutex::new(AdmissionState {
                shutting_down: false,
                pending_total: 0,
                pending_by_ip: HashMap::new(),
                active_count: 0,
            }),
            registry: Mutex::new(RegistryState {
                next_id: 1,
                sockets: HashMap::new(),
                by_user: HashMap::new(),
            }),
            shutdown_tx,
            all_done: Notify::new(),
        })
    }

    /// `session_by_id`, bounded by `dependency_timeout`; running out of time is `Unavailable`.
    pub(crate) async fn check_session(
        &self,
        session_id: Uuid,
    ) -> Result<SessionContext, SessionCheckError> {
        tokio::time::timeout(
            self.settings.dependency_timeout,
            self.sessions.session_by_id(session_id),
        )
        .await
        .unwrap_or(Err(SessionCheckError::Unavailable))
    }

    /// `PresenceVisibility::visible`, bounded by `dependency_timeout`; running out of time is a
    /// `VisibilityError`.
    pub(crate) async fn check_visible(
        &self,
        viewer: &SessionContext,
        targets: &[Uuid],
    ) -> Result<HashSet<Uuid>, VisibilityError> {
        tokio::time::timeout(
            self.settings.dependency_timeout,
            self.visibility.visible(viewer, targets),
        )
        .await
        .unwrap_or(Err(VisibilityError))
    }

    /// Reserves a pre-auth waiting slot and active shutdown slot before switching to WebSocket.
    ///
    /// # Errors
    ///
    /// Returns [`AdmitError::ShuttingDown`] if [`Gateway::shutdown`] has started, or
    /// [`AdmitError::Busy`] if `max_pending` or `max_pending_per_ip` is reached.
    pub fn admit(self: &Arc<Self>, ip: IpAddr) -> Result<Admission, AdmitError> {
        let mut state = self.lock_admission();
        if state.shutting_down {
            return Err(AdmitError::ShuttingDown);
        }
        if self.settings.max_pending == 0
            || self.settings.max_pending_per_ip == 0
            || state.pending_total >= self.settings.max_pending
        {
            return Err(AdmitError::Busy);
        }
        let ip_count = state.pending_by_ip.get(&ip).copied().unwrap_or(0);
        if ip_count >= self.settings.max_pending_per_ip {
            return Err(AdmitError::Busy);
        }
        state.pending_total += 1;
        *state.pending_by_ip.entry(ip).or_insert(0) += 1;
        state.active_count += 1;
        Ok(Admission {
            gateway: Arc::clone(self),
            ip,
            waiting_held: true,
        })
    }

    /// Runs the full WebSocket state machine for an admitted connection.
    pub async fn run(
        self: Arc<Self>,
        admission: Admission,
        transport: impl Transport,
        ctx: SocketContext,
    ) {
        socket::run_socket(self, admission, transport, ctx).await;
    }

    /// Publishes a domain event to every ready socket of `(org_id, user_id)`.
    pub fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: Event) {
        self.bus
            .publish(&Topic::User { org_id, user_id }, BusMessage::Event(event));
    }

    /// Sends a `resync` signal to every ready socket of `(org_id, user_id)`.
    pub fn request_resync(&self, org_id: Uuid, user_id: Uuid) {
        self.bus
            .publish(&Topic::User { org_id, user_id }, BusMessage::Resync);
    }

    /// Signals every claimed socket belonging to `session_id` to disconnect with 4401.
    pub fn disconnect_session(&self, session_id: Uuid) {
        let registry = self.lock_registry();
        for sock in registry.sockets.values() {
            if sock.session_id == session_id {
                let _ = sock.disconnect.send(true);
            }
        }
    }

    /// Signals every claimed socket of `user_id` (in `org_id`, or all orgs if `None`) to
    /// disconnect with 4401.
    pub fn disconnect_user(&self, user_id: Uuid, org_id: Option<Uuid>) {
        let registry = self.lock_registry();
        for sock in registry.sockets.values() {
            if sock.user_id == user_id && org_id.is_none_or(|target| sock.org_id == target) {
                let _ = sock.disconnect.send(true);
            }
        }
    }

    /// Returns the current presence status of `user_id`.
    #[must_use]
    pub fn presence_of(&self, user_id: Uuid) -> PresenceStatus {
        self.presence.status(user_id)
    }

    /// Initiates graceful shutdown, refusing new admissions and closing all sockets with 1001.
    ///
    /// Waits until all outstanding [`Admission`]s and socket tasks exit, or `timeout` elapses.
    pub async fn shutdown(&self, timeout: Duration) {
        {
            let mut state = self.lock_admission();
            state.shutting_down = true;
            let _ = self.shutdown_tx.send(true);
            if state.active_count == 0 {
                return;
            }
        }
        let _ = tokio::time::timeout(timeout, async {
            loop {
                let notified = self.all_done.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.lock_admission().active_count == 0 {
                    break;
                }
                notified.await;
            }
        })
        .await;
    }

    pub(crate) fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        *self.shutdown_tx.borrow()
    }

    pub(crate) fn claim_user_slot(
        self: &Arc<Self>,
        session: &SessionContext,
    ) -> Option<(ClaimedSlot, watch::Receiver<bool>)> {
        let mut registry = self.lock_registry();
        let current = registry.by_user.get(&session.user_id).copied().unwrap_or(0);
        if current >= self.settings.max_sockets_per_user {
            return None;
        }
        let id = registry.next_id;
        registry.next_id = registry.next_id.wrapping_add(1);
        let (tx, rx) = watch::channel(false);
        *registry.by_user.entry(session.user_id).or_insert(0) += 1;
        registry.sockets.insert(
            id,
            ActiveSocket {
                session_id: session.session_id,
                user_id: session.user_id,
                org_id: session.org_id,
                disconnect: tx,
            },
        );
        Some((
            ClaimedSlot {
                gateway: Arc::clone(self),
                id,
                user_id: session.user_id,
            },
            rx,
        ))
    }

    fn update_claimed_org(&self, id: u64, org_id: Uuid) -> bool {
        let mut registry = self.lock_registry();
        if let Some(sock) = registry.sockets.get_mut(&id) {
            sock.org_id = org_id;
            return *sock.disconnect.borrow();
        }
        false
    }

    fn release_user_slot(&self, id: u64, user_id: Uuid) {
        let mut registry = self.lock_registry();
        registry.sockets.remove(&id);
        if let Some(count) = registry.by_user.get_mut(&user_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                registry.by_user.remove(&user_id);
            }
        }
    }

    fn decrement_waiting(&self, ip: IpAddr) {
        let mut state = self.lock_admission();
        decrement_waiting_locked(&mut state, ip);
    }

    fn finish_admission(&self, ip: IpAddr, waiting_held: bool) {
        let notify = {
            let mut state = self.lock_admission();
            if waiting_held {
                decrement_waiting_locked(&mut state, ip);
            }
            state.active_count = state.active_count.saturating_sub(1);
            state.active_count == 0
        };
        if notify {
            self.all_done.notify_waiters();
        }
    }

    fn lock_admission(&self) -> MutexGuard<'_, AdmissionState> {
        match self.admission.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn lock_registry(&self) -> MutexGuard<'_, RegistryState> {
        match self.registry.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

fn decrement_waiting_locked(state: &mut AdmissionState, ip: IpAddr) {
    state.pending_total = state.pending_total.saturating_sub(1);
    if let Some(count) = state.pending_by_ip.get_mut(&ip) {
        *count = count.saturating_sub(1);
        if *count == 0 {
            state.pending_by_ip.remove(&ip);
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::net::Ipv4Addr;
    use std::time::SystemTime;

    use achilles_auth::OrgRole;
    use serde_json::{Value, json};
    use tokio::sync::mpsc;

    use super::*;
    use crate::bus::BroadcastBus;
    use crate::clock::SystemClock;
    use crate::socket::{Inbound, Outbound, TransportClosed};
    use crate::ticket::TicketSettings;

    struct TestSessions(Mutex<HashMap<Uuid, SessionContext>>);
    impl SessionCheck for TestSessions {
        fn session_by_id(
            &self,
            session_id: Uuid,
        ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
            Box::pin(async move {
                self.0
                    .lock()
                    .unwrap()
                    .get(&session_id)
                    .cloned()
                    .ok_or(SessionCheckError::Inactive)
            })
        }
    }

    struct TestVisibility;
    impl PresenceVisibility for TestVisibility {
        fn visible<'a>(
            &'a self,
            viewer: &'a SessionContext,
            targets: &'a [Uuid],
        ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
            Box::pin(async move {
                let _ = viewer;
                Ok(targets.iter().copied().collect())
            })
        }
    }

    struct Chan {
        rx: mpsc::UnboundedReceiver<Inbound>,
        tx: mpsc::UnboundedSender<Outbound>,
        pong: mpsc::WeakUnboundedSender<Inbound>,
    }
    impl Transport for Chan {
        fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>> {
            Box::pin(async move { self.rx.recv().await })
        }
        fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
            Box::pin(async move {
                let ping = matches!(frame, Outbound::Ping);
                self.tx.send(frame).map_err(|_| TransportClosed)?;
                if ping && let Some(p) = self.pong.upgrade() {
                    let _ = p.send(Inbound::Pong);
                }
                Ok(())
            })
        }
    }

    async fn next_text(
        rx: &mut mpsc::UnboundedReceiver<Outbound>,
        within: Duration,
    ) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + within;
        loop {
            match tokio::time::timeout_at(deadline, rx.recv()).await {
                Err(_) | Ok(None) => return None,
                Ok(Some(Outbound::Ping)) => {}
                Ok(Some(Outbound::Text(t))) => return Some(serde_json::from_str(&t).unwrap()),
                Ok(Some(Outbound::Close { .. })) => return None,
            }
        }
    }

    #[tokio::test]
    async fn gateway_event_resync_and_presence_work_across_ping_ticks() {
        let tickets = Arc::new(TicketStore::new(
            Arc::new(SystemClock),
            TicketSettings::default(),
        ));
        let sessions = Arc::new(TestSessions(Mutex::new(HashMap::new())));
        let bus = Arc::new(BroadcastBus::new(64));
        let gw = Gateway::new(
            GatewaySettings {
                ping_interval: Duration::from_millis(50),
                idle_timeout: Duration::from_millis(400),
                offline_grace: Duration::from_millis(120),
                ..GatewaySettings::default()
            },
            tickets.clone(),
            sessions.clone(),
            Arc::new(TestVisibility),
            bus,
        );
        let org = Uuid::now_v7();
        let s1 = SessionContext {
            session_id: Uuid::now_v7(),
            user_id: Uuid::now_v7(),
            org_id: org,
            org_role: OrgRole::Member,
        };
        let s2 = SessionContext {
            session_id: Uuid::now_v7(),
            user_id: Uuid::now_v7(),
            org_id: org,
            org_role: OrgRole::Member,
        };
        sessions.0.lock().unwrap().insert(s1.session_id, s1.clone());
        sessions.0.lock().unwrap().insert(s2.session_id, s2.clone());

        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let mut conns = Vec::new();
        for s in [&s1, &s2] {
            let tok = achilles_auth::new_token();
            tickets.issue(&tok, s.clone(), "http://a.test").unwrap();
            let adm = gw.admit(ip).unwrap();
            let (in_tx, in_rx) = mpsc::unbounded_channel();
            let (out_tx, mut out_rx) = mpsc::unbounded_channel();
            let tr = Chan {
                rx: in_rx,
                tx: out_tx,
                pong: in_tx.downgrade(),
            };
            let task = tokio::spawn(gw.clone().run(
                adm,
                tr,
                SocketContext {
                    ip,
                    origin: "http://a.test".to_owned(),
                    request_id: "r1".to_owned(),
                },
            ));
            in_tx
                .send(Inbound::Text(
                    json!({"type": "auth", "ticket": tok}).to_string(),
                ))
                .unwrap();
            assert_eq!(
                next_text(&mut out_rx, Duration::from_secs(1))
                    .await
                    .unwrap()
                    .get("type")
                    .and_then(Value::as_str),
                Some("ready")
            );
            conns.push((in_tx, out_rx, task));
        }

        let (_, mut rx2, task2) = conns.pop().unwrap();
        let (tx1, mut rx1, task1) = conns.pop().unwrap();

        gw.publish_to_user(
            org,
            s1.user_id,
            Event {
                id: Uuid::now_v7(),
                event_type: "msg.created".to_owned(),
                occurred_at: SystemTime::now(),
                tenant_id: org,
                data: json!({"n": 1}),
            },
        );
        assert_eq!(
            next_text(&mut rx1, Duration::from_secs(1))
                .await
                .unwrap()
                .get("type")
                .and_then(Value::as_str),
            Some("event")
        );
        // Wait longer than ping_interval (50 ms) using timeout_at: s2 receives nothing.
        assert_eq!(next_text(&mut rx2, Duration::from_millis(150)).await, None);

        gw.request_resync(org, s1.user_id);
        assert_eq!(
            next_text(&mut rx1, Duration::from_secs(1))
                .await
                .unwrap()
                .get("type")
                .and_then(Value::as_str),
            Some("resync")
        );

        drop(tx1);
        task1.await.unwrap();
        assert_eq!(gw.presence_of(s1.user_id), PresenceStatus::Online);
        tokio::time::sleep(Duration::from_millis(180)).await;
        assert_eq!(gw.presence_of(s1.user_id), PresenceStatus::Offline);
        task2.abort();
        let _ = task2.await;
    }
}
