//! Registry-level background revalidation for document socket leases.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

use achilles_auth::SessionContext;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::MissedTickBehavior;
use uuid::Uuid;

use crate::gateway::SessionCheckError;
use crate::registry::pending_checks::PendingChecks;
use crate::registry::{SocketKind, SocketRegistry};

/// Clears `active_revalidator` on drop when it still matches `gen_id` (panics, aborts, or
/// futures dropped before their first poll).
pub(super) struct RevalidatorGuard {
    registry: Weak<SocketRegistry>,
    gen_id: u64,
    armed: bool,
}

impl RevalidatorGuard {
    pub(super) fn new(registry: Weak<SocketRegistry>, gen_id: u64) -> Self {
        Self {
            registry,
            gen_id,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for RevalidatorGuard {
    fn drop(&mut self) {
        if self.armed
            && let Some(registry) = self.registry.upgrade()
        {
            let mut state = registry.lock();
            if state.active_revalidator == Some(self.gen_id) {
                state.active_revalidator = None;
            }
        }
    }
}

fn clear_revalidator(weak: &Weak<SocketRegistry>, gen_id: u64, guard: &mut RevalidatorGuard) {
    if let Some(registry) = weak.upgrade() {
        let mut state = registry.lock();
        if state.active_revalidator == Some(gen_id) {
            state.active_revalidator = None;
        }
    }
    guard.disarm();
}

pub(super) async fn revalidate_documents(
    weak: Weak<SocketRegistry>,
    gen_id: u64,
    revalidate_interval: Duration,
    mut shutdown_rx: watch::Receiver<bool>,
    mut guard: RevalidatorGuard,
) {
    // A zero interval would panic in `interval_at`; clamp it to 1 ms.
    let revalidate_interval = if revalidate_interval.is_zero() {
        Duration::from_millis(1)
    } else {
        revalidate_interval
    };
    let mut interval = tokio::time::interval_at(
        tokio::time::Instant::now() + revalidate_interval,
        revalidate_interval,
    );
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);

    // The tick schedule never waits for checks: ticks only queue work, and each finished
    // check is applied as soon as it lands, so a hung check delays no other session.
    let mut join_set: JoinSet<(Uuid, Result<SessionContext, SessionCheckError>)> = JoinSet::new();
    let mut pending = PendingChecks::default();
    // Task id to session id, so a panicked check still frees its session's in-flight slot.
    let mut task_sessions: HashMap<tokio::task::Id, Uuid> = HashMap::new();

    loop {
        if *shutdown_rx.borrow() {
            clear_revalidator(&weak, gen_id, &mut guard);
            return;
        }
        tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    clear_revalidator(&weak, gen_id, &mut guard);
                    return;
                }
            }
            joined = join_set.join_next_with_id(), if !join_set.is_empty() => {
                let Some(registry) = weak.upgrade() else {
                    guard.disarm();
                    return;
                };
                if let Some(result) = joined {
                    match result {
                        Ok((task_id, (session_id, check_result))) => {
                            task_sessions.remove(&task_id);
                            pending.finish(session_id);
                            apply_revalidation_result(&registry, session_id, check_result);
                        }
                        Err(err) => {
                            if let Some(session_id) = task_sessions.remove(&err.id()) {
                                pending.finish(session_id);
                            }
                        }
                    }
                }
                start_queued_checks(
                    &mut join_set,
                    &mut pending,
                    &mut task_sessions,
                    &registry,
                );
            }
            _ = interval.tick() => {
                let Some(registry) = weak.upgrade() else {
                    guard.disarm();
                    return;
                };
                let session_ids = {
                    let mut state = registry.lock();
                    if state.shutting_down {
                        if state.active_revalidator == Some(gen_id) {
                            state.active_revalidator = None;
                        }
                        guard.disarm();
                        return;
                    }
                    let ids: HashSet<Uuid> = state
                        .sockets
                        .values()
                        .filter(|s| s.kind == SocketKind::Document)
                        .map(|s| s.session_id)
                        .collect();
                    if ids.is_empty() {
                        if state.active_revalidator == Some(gen_id) {
                            state.active_revalidator = None;
                        }
                        guard.disarm();
                        return;
                    }
                    ids
                };
                pending.offer(session_ids);
                start_queued_checks(
                    &mut join_set,
                    &mut pending,
                    &mut task_sessions,
                    &registry,
                );
            }
        }
    }
}

/// Starts queued checks until every concurrency slot is taken or the queue is empty.
fn start_queued_checks(
    join_set: &mut JoinSet<(Uuid, Result<SessionContext, SessionCheckError>)>,
    pending: &mut PendingChecks,
    task_sessions: &mut HashMap<tokio::task::Id, Uuid>,
    registry: &Arc<SocketRegistry>,
) {
    while let Some(session_id) = pending.start_next() {
        let reg = Arc::clone(registry);
        let handle = join_set.spawn(async move {
            let result = reg.check_session(session_id).await;
            (session_id, result)
        });
        task_sessions.insert(handle.id(), session_id);
    }
}

fn apply_revalidation_result(
    registry: &SocketRegistry,
    session_id: Uuid,
    result: Result<SessionContext, SessionCheckError>,
) {
    match result {
        Ok(fresh) => {
            let senders: Vec<Arc<watch::Sender<SessionContext>>> = {
                let mut state = registry.lock();
                let mut senders = Vec::new();
                for sock in state.sockets.values_mut() {
                    if sock.kind == SocketKind::Document && sock.session_id == session_id {
                        sock.org_id = fresh.org_id;
                        senders.push(Arc::clone(&sock.session_tx));
                    }
                }
                senders
            };
            // On the blocking pool: a watch send waits while a receiver holds a Ref, and one careless
            // consumer must not hold up this loop for every other session.
            tokio::task::spawn_blocking(move || {
                for sender in &senders {
                    sender.send_replace(fresh.clone());
                }
            });
        }
        Err(SessionCheckError::Inactive) => {
            let senders = registry.mark_disconnected(|sock| sock.session_id == session_id);
            tokio::task::spawn_blocking(move || {
                for sender in &senders {
                    let _ = sender.send(true);
                }
            });
        }
        Err(SessionCheckError::Unavailable) => {
            tracing::warn!(
                session_id = %session_id,
                code = "unavailable",
                "ws dependency unavailable"
            );
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::atomic::{AtomicUsize, Ordering};

    use achilles_auth::OrgRole;
    use tokio::sync::Notify;

    use super::*;
    use crate::BoxFuture;
    use crate::gateway::SessionCheck;
    use crate::registry::RegistrySettings;
    use crate::registry::tests::{NoopSessions, session};

    #[test]
    fn revalidator_guard_only_clears_matching_generation_and_respects_disarm() {
        let reg = SocketRegistry::new(RegistrySettings::default(), Arc::new(NoopSessions));
        reg.lock().active_revalidator = Some(2);

        // Stale generation guard must not clear a newer active generation.
        let stale = RevalidatorGuard::new(Arc::downgrade(&reg), 1);
        drop(stale);
        assert_eq!(reg.lock().active_revalidator, Some(2));

        // Disarmed current generation guard leaves active_revalidator untouched.
        let mut disarmed = RevalidatorGuard::new(Arc::downgrade(&reg), 2);
        disarmed.disarm();
        drop(disarmed);
        assert_eq!(reg.lock().active_revalidator, Some(2));

        // Armed current generation guard clears active_revalidator on drop (panic/abort/unpolled).
        let current = RevalidatorGuard::new(Arc::downgrade(&reg), 2);
        drop(current);
        assert_eq!(reg.lock().active_revalidator, None);
    }

    #[tokio::test]
    async fn zero_revalidate_interval_is_clamped_and_does_not_panic() {
        let reg = SocketRegistry::new(RegistrySettings::default(), Arc::new(NoopSessions));
        reg.lock().active_revalidator = Some(7);
        let guard = RevalidatorGuard::new(Arc::downgrade(&reg), 7);
        let task = tokio::spawn(revalidate_documents(
            Arc::downgrade(&reg),
            7,
            Duration::ZERO,
            reg.subscribe_shutdown(),
            guard,
        ));
        // No document leases: the first clamped tick finds none and the task exits.
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("revalidator finishes")
            .unwrap();
        assert_eq!(reg.lock().active_revalidator, None);
    }

    #[tokio::test]
    async fn claim_outside_runtime_leaves_revalidator_none_and_next_claim_starts_it() {
        let reg = SocketRegistry::new(
            RegistrySettings {
                revalidate_interval: Duration::from_millis(40),
                ..RegistrySettings::default()
            },
            Arc::new(NoopSessions),
        );
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let reg_thread = Arc::clone(&reg);
        let (_adm1, lease1) = std::thread::spawn(move || {
            let adm = reg_thread.admit(ip).unwrap();
            let s = session(Uuid::now_v7(), Uuid::now_v7());
            let lease = reg_thread.claim(&adm, SocketKind::Document, &s).unwrap();
            (adm, lease)
        })
        .join()
        .unwrap();
        assert_eq!(reg.lock().active_revalidator, None);

        let adm2 = reg.admit(ip).unwrap();
        let s2 = session(Uuid::now_v7(), Uuid::now_v7());
        let lease2 = reg.claim(&adm2, SocketKind::Document, &s2).unwrap();
        assert!(reg.lock().active_revalidator.is_some());
        let mut rx1 = lease1.disconnect_rx();
        let mut rx2 = lease2.disconnect_rx();
        tokio::time::timeout(Duration::from_millis(500), rx1.wait_for(|v| *v))
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_millis(500), rx2.wait_for(|v| *v))
            .await
            .unwrap()
            .unwrap();
    }

    struct BoundedSessions {
        active: AtomicUsize,
        max_active: AtomicUsize,
        seen: AtomicUsize,
        done: Notify,
        target: usize,
    }

    impl SessionCheck for BoundedSessions {
        fn session_by_id(
            &self,
            session_id: Uuid,
        ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
            Box::pin(async move {
                let now = self.active.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_active.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(15)).await;
                self.active.fetch_sub(1, Ordering::SeqCst);
                if self.seen.fetch_add(1, Ordering::SeqCst) + 1 >= self.target {
                    self.done.notify_waiters();
                }
                Ok(SessionContext {
                    session_id,
                    user_id: Uuid::now_v7(),
                    org_id: Uuid::now_v7(),
                    org_role: OrgRole::Member,
                })
            })
        }
    }

    #[tokio::test]
    async fn revalidator_caps_in_flight_checks_at_16() {
        let total = 24;
        let sessions = Arc::new(BoundedSessions {
            active: AtomicUsize::new(0),
            max_active: AtomicUsize::new(0),
            seen: AtomicUsize::new(0),
            done: Notify::new(),
            target: total,
        });
        let reg = SocketRegistry::new(
            RegistrySettings {
                revalidate_interval: Duration::from_millis(50),
                max_document_per_user: 30,
                ..RegistrySettings::default()
            },
            sessions.clone(),
        );
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let adm = reg.admit(ip).unwrap();
        let user = Uuid::now_v7();
        let org = Uuid::now_v7();
        let _leases: Vec<_> = (0..total)
            .map(|_| {
                reg.claim(&adm, SocketKind::Document, &session(user, org))
                    .unwrap()
            })
            .collect();

        tokio::time::timeout(Duration::from_secs(2), sessions.done.notified())
            .await
            .expect("all 24 checks finish");
        let max_seen = sessions.max_active.load(Ordering::SeqCst);
        assert!((1..=16).contains(&max_seen), "max_active was {max_seen}");
        assert!(sessions.seen.load(Ordering::SeqCst) >= total);
    }
}
