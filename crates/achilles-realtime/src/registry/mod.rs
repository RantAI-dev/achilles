//! Shared socket admission, per-user/per-kind lease tracking, disconnect fan-out, and shutdown
//! drain for gateway and document WebSockets.

mod pending_checks;
mod revalidate;

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use achilles_auth::SessionContext;
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::gateway::{SessionCheck, SessionCheckError};
use crate::registry::revalidate::{RevalidatorGuard, revalidate_documents};

/// Which WebSocket endpoint owns a claimed [`SocketLease`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SocketKind {
    /// The user-level gateway socket (`/v1/ws`).
    Gateway,
    /// A collaborative document socket.
    Document,
}

/// Capacity limits and timeouts for [`SocketRegistry`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegistrySettings {
    pub max_pending: usize,
    pub max_pending_per_ip: usize,
    pub max_gateway_per_user: usize,
    pub max_document_per_user: usize,
    pub revalidate_interval: Duration,
    pub dependency_timeout: Duration,
}

impl Default for RegistrySettings {
    fn default() -> Self {
        Self {
            max_pending: 1_000,
            max_pending_per_ip: 64,
            max_gateway_per_user: 10,
            max_document_per_user: 32,
            revalidate_interval: Duration::from_secs(60),
            dependency_timeout: Duration::from_secs(5),
        }
    }
}

/// Why [`SocketRegistry::admit`] refused an upgrade before 101 Switching Protocols.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdmitError {
    /// Too many sockets are currently waiting for their `auth` frame (overall or from this IP).
    Busy,
    /// The registry is shutting down.
    ShuttingDown,
}

/// Why [`SocketRegistry::claim`] refused to register an authenticated socket.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimError {
    /// The user already holds the maximum number of sockets of that kind.
    LimitReached,
    /// The registry is shutting down.
    ShuttingDown,
}

pub(super) struct ActiveSocket {
    pub(super) kind: SocketKind,
    pub(super) session_id: Uuid,
    user_id: Uuid,
    pub(super) org_id: Uuid,
    disconnected: bool,
    disconnect_tx: Arc<watch::Sender<bool>>,
    pub(super) session_tx: Arc<watch::Sender<SessionContext>>,
}

pub(super) struct State {
    pub(super) shutting_down: bool,
    pending_total: usize,
    pending_by_ip: HashMap<IpAddr, usize>,
    active_count: usize,
    next_id: u64,
    pub(super) sockets: HashMap<u64, ActiveSocket>,
    by_user: HashMap<(Uuid, SocketKind), usize>,
    pub(super) active_revalidator: Option<u64>,
    next_revalidator_gen: u64,
}

/// RAII token returned by [`SocketRegistry::admit`].
///
/// Tracks two lifetimes: the pre-auth waiting slot (released by [`Admission::release_waiting`] or
/// on drop) and the active count awaited by [`SocketRegistry::shutdown`] (held until drop).
pub struct Admission {
    registry: Arc<SocketRegistry>,
    ip: IpAddr,
    waiting_held: bool,
}

impl Admission {
    /// Frees the pre-auth waiting slot while keeping this connection in the shutdown drain.
    pub fn release_waiting(&mut self) {
        if self.waiting_held {
            self.waiting_held = false;
            self.registry.decrement_waiting(self.ip);
        }
    }
}

impl Drop for Admission {
    fn drop(&mut self) {
        self.registry.finish_admission(self.ip, self.waiting_held);
        self.waiting_held = false;
    }
}

/// RAII registration for an authenticated socket of [`SocketKind`].
///
/// Holds pre-subscribed watch receivers created under the registry lock during
/// [`SocketRegistry::claim`] so signals sent immediately after `claim` are never missed, and
/// releases the per-user slot and shutdown drain count on drop.
pub struct SocketLease {
    registry: Arc<SocketRegistry>,
    id: u64,
    user_id: Uuid,
    kind: SocketKind,
    disconnect_rx: watch::Receiver<bool>,
    shutdown_rx: watch::Receiver<bool>,
    session_rx: watch::Receiver<SessionContext>,
}

impl SocketLease {
    /// Returns the kind of socket this lease represents.
    #[must_use]
    pub fn kind(&self) -> SocketKind {
        self.kind
    }

    /// Returns a receiver that becomes `true` when this socket is disconnected by logout,
    /// revocation, deactivation, or password reset.
    #[must_use]
    pub fn disconnect_rx(&self) -> watch::Receiver<bool> {
        self.disconnect_rx.clone()
    }

    /// Returns a receiver that becomes `true` when [`SocketRegistry::shutdown`] starts.
    #[must_use]
    pub fn shutdown_rx(&self) -> watch::Receiver<bool> {
        self.shutdown_rx.clone()
    }

    /// Returns a receiver that yields fresh [`SessionContext`] values on document revalidation
    /// ticks.
    #[must_use]
    pub fn session_rx(&self) -> watch::Receiver<SessionContext> {
        self.session_rx.clone()
    }

    /// Updates the lease's tracked `org_id` from `session` and returns whether this socket has
    /// already been marked for disconnect. Does not send on `session_rx`.
    pub fn update_session_and_is_disconnected(&self, session: &SessionContext) -> bool {
        let mut state = self.registry.lock();
        if let Some(sock) = state.sockets.get_mut(&self.id) {
            sock.org_id = session.org_id;
            return sock.disconnected;
        }
        false
    }
}

impl Drop for SocketLease {
    fn drop(&mut self) {
        self.registry
            .release_lease(self.id, self.user_id, self.kind);
    }
}

/// Coordinates socket admission, per-kind user caps, disconnect signals, and shutdown drain across
/// all WebSocket endpoints.
pub struct SocketRegistry {
    settings: RegistrySettings,
    sessions: Arc<dyn SessionCheck>,
    state: Mutex<State>,
    shutdown_tx: watch::Sender<bool>,
    all_done: Notify,
}

impl SocketRegistry {
    /// Creates a new registry with the given `settings` and `sessions` store.
    #[must_use]
    pub fn new(settings: RegistrySettings, sessions: Arc<dyn SessionCheck>) -> Arc<Self> {
        let (shutdown_tx, _) = watch::channel(false);
        Arc::new(Self {
            settings,
            sessions,
            state: Mutex::new(State {
                shutting_down: false,
                pending_total: 0,
                pending_by_ip: HashMap::new(),
                active_count: 0,
                next_id: 1,
                sockets: HashMap::new(),
                by_user: HashMap::new(),
                active_revalidator: None,
                next_revalidator_gen: 1,
            }),
            shutdown_tx,
            all_done: Notify::new(),
        })
    }

    /// Reserves a pre-auth waiting slot and active shutdown slot before switching to WebSocket.
    ///
    /// # Errors
    ///
    /// Returns [`AdmitError::ShuttingDown`] if [`SocketRegistry::shutdown`] has started, or
    /// [`AdmitError::Busy`] if `max_pending` or `max_pending_per_ip` is reached.
    pub fn admit(self: &Arc<Self>, ip: IpAddr) -> Result<Admission, AdmitError> {
        let mut state = self.lock();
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
            registry: Arc::clone(self),
            ip,
            waiting_held: true,
        })
    }

    /// Registers an authenticated socket of `kind` for `session`, returning a [`SocketLease`].
    ///
    /// # Errors
    ///
    /// Returns [`ClaimError::ShuttingDown`] if shutdown has started, or [`ClaimError::LimitReached`]
    /// if the user has reached the per-kind socket cap.
    pub fn claim(
        self: &Arc<Self>,
        _admission: &Admission,
        kind: SocketKind,
        session: &SessionContext,
    ) -> Result<SocketLease, ClaimError> {
        let mut state = self.lock();
        if state.shutting_down {
            return Err(ClaimError::ShuttingDown);
        }
        let limit = match kind {
            SocketKind::Gateway => self.settings.max_gateway_per_user,
            SocketKind::Document => self.settings.max_document_per_user,
        };
        let current = state
            .by_user
            .get(&(session.user_id, kind))
            .copied()
            .unwrap_or(0);
        if current >= limit {
            return Err(ClaimError::LimitReached);
        }

        let id = state.next_id;
        state.next_id = state.next_id.wrapping_add(1);
        let (disconnect_tx, disconnect_rx) = watch::channel(false);
        let shutdown_rx = self.shutdown_tx.subscribe();
        let (session_tx, session_rx) = watch::channel(session.clone());

        *state.by_user.entry((session.user_id, kind)).or_insert(0) += 1;
        state.active_count += 1;
        state.sockets.insert(
            id,
            ActiveSocket {
                kind,
                session_id: session.session_id,
                user_id: session.user_id,
                org_id: session.org_id,
                disconnected: false,
                disconnect_tx: Arc::new(disconnect_tx),
                session_tx: Arc::new(session_tx),
            },
        );

        let spawn_revalidator = if kind == SocketKind::Document
            && state.active_revalidator.is_none()
        {
            match tokio::runtime::Handle::try_current() {
                Ok(handle) => {
                    let gen_id = state.next_revalidator_gen;
                    state.next_revalidator_gen = state.next_revalidator_gen.wrapping_add(1);
                    state.active_revalidator = Some(gen_id);
                    let weak = Arc::downgrade(self);
                    let revalidator_shutdown = self.shutdown_tx.subscribe();
                    let guard = RevalidatorGuard::new(Weak::clone(&weak), gen_id);
                    Some((handle, weak, gen_id, revalidator_shutdown, guard))
                }
                Err(_) => {
                    tracing::warn!(
                        "document lease claimed outside a tokio runtime; revalidator not started"
                    );
                    None
                }
            }
        } else {
            None
        };
        drop(state);

        if let Some((handle, weak, gen_id, revalidator_shutdown, guard)) = spawn_revalidator {
            handle.spawn(revalidate_documents(
                weak,
                gen_id,
                self.settings.revalidate_interval,
                revalidator_shutdown,
                guard,
            ));
        }

        Ok(SocketLease {
            registry: Arc::clone(self),
            id,
            user_id: session.user_id,
            kind,
            disconnect_rx,
            shutdown_rx,
            session_rx,
        })
    }

    /// Calls `SessionCheck::session_by_id` bounded by `dependency_timeout`, mapping timeouts to
    /// [`SessionCheckError::Unavailable`].
    pub async fn check_session(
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

    /// Signals every live lease belonging to `session_id` (of any kind) to disconnect.
    pub fn disconnect_session(&self, session_id: Uuid) {
        self.disconnect_matching(|sock| sock.session_id == session_id);
    }

    /// Signals every live lease of `user_id` (in `org_id`, or all orgs if `None`) to disconnect.
    pub fn disconnect_user(&self, user_id: Uuid, org_id: Option<Uuid>) {
        self.disconnect_matching(|sock| {
            sock.user_id == user_id && org_id.is_none_or(|target| sock.org_id == target)
        });
    }

    fn disconnect_matching(&self, is_target: impl Fn(&ActiveSocket) -> bool) {
        // Send outside the lock: a watch send waits while a receiver holds a Ref.
        for sender in &self.mark_disconnected(is_target) {
            let _ = sender.send(true);
        }
    }

    /// Flags the matching leases as disconnected under the lock and returns their senders, so the
    /// caller decides where the possibly blocking sends run.
    pub(super) fn mark_disconnected(
        &self,
        is_target: impl Fn(&ActiveSocket) -> bool,
    ) -> Vec<Arc<watch::Sender<bool>>> {
        let mut state = self.lock();
        let mut senders = Vec::new();
        for sock in state.sockets.values_mut() {
            if is_target(sock) {
                sock.disconnected = true;
                senders.push(Arc::clone(&sock.disconnect_tx));
            }
        }
        senders
    }

    /// Initiates graceful shutdown, refusing new admissions and claims and signaling all leases.
    ///
    /// Waits until every outstanding [`Admission`] and [`SocketLease`] drops, or `timeout` elapses.
    pub async fn shutdown(&self, timeout: Duration) {
        let active_count = {
            let mut state = self.lock();
            state.shutting_down = true;
            state.active_count
        };
        // Send outside the lock: a watch send waits while a receiver holds a Ref.
        // `send_replace` stores the flag even when no receiver is alive.
        self.shutdown_tx.send_replace(true);
        if active_count == 0 {
            return;
        }
        let _ = tokio::time::timeout(timeout, async {
            loop {
                let notified = self.all_done.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.lock().active_count == 0 {
                    break;
                }
                notified.await;
            }
        })
        .await;
    }

    /// Returns a receiver that becomes `true` when [`SocketRegistry::shutdown`] starts.
    #[must_use]
    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    /// Returns `true` if [`SocketRegistry::shutdown`] has started.
    #[must_use]
    pub fn is_shutting_down(&self) -> bool {
        self.lock().shutting_down
    }

    fn decrement_waiting(&self, ip: IpAddr) {
        let mut state = self.lock();
        decrement_waiting_locked(&mut state, ip);
    }

    fn finish_admission(&self, ip: IpAddr, waiting_held: bool) {
        let notify = {
            let mut state = self.lock();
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

    fn release_lease(&self, id: u64, user_id: Uuid, kind: SocketKind) {
        let notify = {
            let mut state = self.lock();
            state.sockets.remove(&id);
            if let Some(count) = state.by_user.get_mut(&(user_id, kind)) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    state.by_user.remove(&(user_id, kind));
                }
            }
            state.active_count = state.active_count.saturating_sub(1);
            state.active_count == 0
        };
        if notify {
            self.all_done.notify_waiters();
        }
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, State> {
        match self.state.lock() {
            Ok(guard) => guard,
            // Poisoned locks recover the inner state rather than panicking inside drop guards.
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

fn decrement_waiting_locked(state: &mut State, ip: IpAddr) {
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

    use achilles_auth::OrgRole;

    use super::*;
    use crate::BoxFuture;

    pub(super) struct NoopSessions;
    impl SessionCheck for NoopSessions {
        fn session_by_id(
            &self,
            _session_id: Uuid,
        ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
            Box::pin(async { Err(SessionCheckError::Inactive) })
        }
    }

    pub(super) fn session(user_id: Uuid, org_id: Uuid) -> SessionContext {
        SessionContext {
            session_id: Uuid::now_v7(),
            user_id,
            org_id,
            org_role: OrgRole::Member,
        }
    }

    #[test]
    fn kind_caps_are_independent_and_drop_frees_only_its_own_kind() {
        let reg = SocketRegistry::new(
            RegistrySettings {
                max_gateway_per_user: 1,
                max_document_per_user: 2,
                ..RegistrySettings::default()
            },
            Arc::new(NoopSessions),
        );
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let adm = reg.admit(ip).unwrap();
        let user = Uuid::now_v7();
        let org = Uuid::now_v7();
        let s1 = session(user, org);

        let gw = reg.claim(&adm, SocketKind::Gateway, &s1).unwrap();
        assert_eq!(gw.kind(), SocketKind::Gateway);
        assert_eq!(
            reg.claim(&adm, SocketKind::Gateway, &s1).err(),
            Some(ClaimError::LimitReached)
        );

        let d1 = reg.claim(&adm, SocketKind::Document, &s1).unwrap();
        let _d2 = reg.claim(&adm, SocketKind::Document, &s1).unwrap();
        assert_eq!(
            reg.claim(&adm, SocketKind::Document, &s1).err(),
            Some(ClaimError::LimitReached)
        );

        drop(d1);
        assert_eq!(
            reg.claim(&adm, SocketKind::Gateway, &s1).err(),
            Some(ClaimError::LimitReached)
        );
        assert!(reg.claim(&adm, SocketKind::Document, &s1).is_ok());
    }

    #[test]
    fn active_count_and_disconnect_across_kinds_work() {
        let reg = SocketRegistry::new(RegistrySettings::default(), Arc::new(NoopSessions));
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let adm = reg.admit(ip).unwrap();
        let s1 = session(Uuid::now_v7(), Uuid::now_v7());
        let s2 = SessionContext {
            session_id: Uuid::now_v7(),
            ..s1.clone()
        };

        let l1 = reg.claim(&adm, SocketKind::Gateway, &s1).unwrap();
        let l2 = reg.claim(&adm, SocketKind::Document, &s1).unwrap();
        let l3 = reg.claim(&adm, SocketKind::Document, &s2).unwrap();

        let rx1 = l1.disconnect_rx();
        let rx2 = l2.disconnect_rx();
        let rx3 = l3.disconnect_rx();

        reg.disconnect_session(s1.session_id);
        assert!(*rx1.borrow());
        assert!(*rx2.borrow());
        assert!(!*rx3.borrow());

        reg.disconnect_user(s1.user_id, Some(s1.org_id));
        assert!(*rx3.borrow());
    }

    #[test]
    fn update_session_does_not_publish_on_session_rx() {
        let reg = SocketRegistry::new(RegistrySettings::default(), Arc::new(NoopSessions));
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let adm = reg.admit(ip).unwrap();
        let s1 = session(Uuid::now_v7(), Uuid::now_v7());
        let lease = reg.claim(&adm, SocketKind::Document, &s1).unwrap();
        let mut session_rx = lease.session_rx();
        session_rx.borrow_and_update();

        let moved = SessionContext {
            org_id: Uuid::now_v7(),
            ..s1.clone()
        };
        assert!(!lease.update_session_and_is_disconnected(&moved));
        assert!(!session_rx.has_changed().unwrap());
    }
}
