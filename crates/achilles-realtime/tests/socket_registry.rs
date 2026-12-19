#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W4-8, the one socket registry for gateway and document sockets (plan
//! behaviours 1 to 12). Written by the lead before the build; do not edit to make them pass.
//!
//! A "document lease" here is what the W4-3 document socket will hold: an `Admission` from the
//! registry plus a `SocketLease` of `SocketKind::Document`. No document socket exists yet, so these
//! tests hold the lease directly and read its `disconnect_rx`, `shutdown_rx` and `session_rx`.

mod support;

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{OrgRole, SessionContext};
use achilles_realtime::BoxFuture;
use achilles_realtime::gateway::{AdmitError, GatewaySettings, SessionCheck, SessionCheckError};
use achilles_realtime::registry::{
    Admission, ClaimError, RegistrySettings, SocketKind, SocketLease, SocketRegistry,
};
use support::{FakeSessions, IP, World, fast};
use tokio::sync::{Barrier, watch};
use uuid::Uuid;

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

async fn becomes_true(rx: &mut watch::Receiver<bool>, within: Duration) -> bool {
    matches!(
        tokio::time::timeout(within, rx.wait_for(|v| *v)).await,
        Ok(Ok(_))
    )
}

/// An admitted and claimed document lease with its waiting slot already released, the way the W4-3
/// socket will hold one once it is ready.
fn document(registry: &Arc<SocketRegistry>, session: &SessionContext) -> (Admission, SocketLease) {
    let mut admission = registry.admit(IP).unwrap();
    let lease = registry
        .claim(&admission, SocketKind::Document, session)
        .unwrap();
    admission.release_waiting();
    (admission, lease)
}

/// Same user, another org: the shape of a user who belongs to two organizations.
fn in_other_org(world: &World, of: &SessionContext) -> SessionContext {
    let session = SessionContext {
        session_id: Uuid::now_v7(),
        org_id: Uuid::now_v7(),
        ..of.clone()
    };
    world.sessions.add(&session);
    session
}

/// Counts session checks (in total and per session) and can make chosen sessions hang forever.
#[derive(Default)]
struct CountingSessions {
    inner: FakeSessions,
    calls: AtomicUsize,
    per_session: Mutex<HashMap<Uuid, usize>>,
    hanging: Mutex<HashSet<Uuid>>,
    /// Hung checks whose future was dropped (cut by a timeout or aborted).
    hung_dropped: Arc<AtomicUsize>,
}

impl CountingSessions {
    fn calls_for(&self, session_id: Uuid) -> usize {
        self.per_session
            .lock()
            .unwrap()
            .get(&session_id)
            .copied()
            .unwrap_or(0)
    }
}

struct CountDrop(Arc<AtomicUsize>);

impl Drop for CountDrop {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

impl SessionCheck for CountingSessions {
    fn session_by_id(
        &self,
        session_id: Uuid,
    ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            *self
                .per_session
                .lock()
                .unwrap()
                .entry(session_id)
                .or_insert(0) += 1;
            let hangs = self.hanging.lock().unwrap().contains(&session_id);
            if hangs {
                let _dropped = CountDrop(self.hung_dropped.clone());
                std::future::pending::<()>().await;
            }
            self.inner.session_by_id(session_id).await
        })
    }
}

fn member(org_id: Uuid) -> SessionContext {
    SessionContext {
        session_id: Uuid::now_v7(),
        user_id: Uuid::now_v7(),
        org_id,
        org_role: OrgRole::Member,
    }
}

fn registry_with(sessions: Arc<CountingSessions>, interval: Duration) -> Arc<SocketRegistry> {
    SocketRegistry::new(
        RegistrySettings {
            revalidate_interval: interval,
            dependency_timeout: ms(5_000),
            ..RegistrySettings::default()
        },
        sessions,
    )
}

fn fast_registry(sessions: Arc<CountingSessions>) -> Arc<SocketRegistry> {
    SocketRegistry::new(
        RegistrySettings {
            revalidate_interval: ms(100),
            dependency_timeout: ms(2_000),
            ..RegistrySettings::default()
        },
        sessions,
    )
}

#[test]
fn registry_defaults_are_the_ticket_caps() {
    let settings = RegistrySettings::default();
    assert_eq!(settings.max_gateway_per_user, 10);
    assert_eq!(settings.max_document_per_user, 32);
    assert_eq!(settings.max_pending_per_ip, 64);
    assert_eq!(settings.revalidate_interval, Duration::from_secs(60));
    assert_eq!(GatewaySettings::default().max_document_sockets_per_user, 32);
    assert_eq!(GatewaySettings::default().max_sockets_per_user, 10);
    assert_eq!(GatewaySettings::default().max_pending_per_ip, 64);
}

// Behaviour 16 (W4-54): 32 document upgrades plus one gateway upgrade from one address, all
// still waiting to authenticate, must fit the per-address pre-auth pool. At a limit of 20 the
// 21st admission is refused Busy before anyone signs in.
#[test]
fn sixteen_32_document_upgrades_and_one_gateway_from_one_address_wait_together() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = fast_registry(sessions);
    let mut admissions = Vec::new();
    for _ in 0..33 {
        admissions.push(
            registry
                .admit(IP)
                .expect("pre-auth admission from one address"),
        );
    }
    for admission in &mut admissions {
        admission.release_waiting();
    }
}

// Behaviour 1.
#[tokio::test]
async fn one_caps_are_per_kind_10_gateway_and_32_document() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);

    let mut docs = Vec::new();
    for _ in 0..32 {
        docs.push(document(&registry, &me));
    }
    let spare = registry.admit(IP).unwrap();
    assert_eq!(
        registry.claim(&spare, SocketKind::Document, &me).err(),
        Some(ClaimError::LimitReached),
        "the 33rd document lease"
    );

    // Thirty-two document leases leave all ten gateway sockets free.
    let mut sockets = Vec::new();
    for _ in 0..10 {
        sockets.push(world.connect(&me).await);
    }
    assert_eq!(
        registry.claim(&spare, SocketKind::Gateway, &me).err(),
        Some(ClaimError::LimitReached),
        "the ten gateway sockets are counted in the registry"
    );
    let mut eleventh = world.open();
    eleventh.send_json(serde_json::json!({"type": "auth", "ticket": world.ticket(&me)}));
    eleventh.expect_error_close("rate_limited", 4429).await;

    // Dropping a document lease frees one document slot and no gateway slot.
    drop(docs.pop());
    assert_eq!(
        registry.claim(&spare, SocketKind::Gateway, &me).err(),
        Some(ClaimError::LimitReached)
    );
    let again = registry.claim(&spare, SocketKind::Document, &me);
    assert!(again.is_ok(), "a freed document slot is reusable");
}

// Behaviour 2.
#[tokio::test]
async fn two_the_waiting_pool_is_shared_by_both_kinds() {
    let world = World::new(GatewaySettings {
        max_pending_per_ip: 2,
        ..fast()
    });
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);

    let mut doc_admission = registry.admit(IP).unwrap();
    let gateway_waiting = world.open();
    assert!(matches!(registry.admit(IP), Err(AdmitError::Busy)));
    assert!(matches!(world.gateway.admit(IP), Err(AdmitError::Busy)));

    let lease = registry
        .claim(&doc_admission, SocketKind::Document, &me)
        .unwrap();
    doc_admission.release_waiting();
    assert!(registry.admit(IP).is_ok(), "release_waiting frees the slot");

    // A released admission still holds the drain, on its own.
    drop(lease);
    drop(gateway_waiting);
    tokio::time::sleep(ms(100)).await; // the waiting gateway socket sees its peer gone and ends
    let gateway = world.gateway.clone();
    let shutdown = tokio::spawn(async move { gateway.shutdown(Duration::from_secs(2)).await });
    tokio::time::sleep(ms(150)).await;
    assert!(
        !shutdown.is_finished(),
        "the document admission is outstanding"
    );
    drop(doc_admission);
    tokio::time::timeout(Duration::from_secs(1), shutdown)
        .await
        .expect("shutdown returns once the document admission drops")
        .unwrap();
}

// Behaviours 3 and 6.
#[tokio::test]
async fn three_six_shutdown_reaches_document_leases_and_waits_for_them() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let (admission, lease) = document(&registry, &me);
    let later = registry.admit(IP).unwrap();
    let mut shutdown_rx = lease.shutdown_rx();
    assert!(!*shutdown_rx.borrow());

    let started = std::time::Instant::now();
    let gateway = world.gateway.clone();
    let shutdown = tokio::spawn(async move { gateway.shutdown(Duration::from_secs(2)).await });
    assert!(becomes_true(&mut shutdown_rx, ms(500)).await);
    assert!(registry.is_shutting_down());
    assert!(matches!(registry.admit(IP), Err(AdmitError::ShuttingDown)));
    assert_eq!(
        registry.claim(&later, SocketKind::Document, &me).err(),
        Some(ClaimError::ShuttingDown)
    );
    drop(later);

    tokio::time::sleep(ms(150)).await;
    assert!(
        !shutdown.is_finished(),
        "a document admission is outstanding"
    );
    drop(lease);
    drop(admission);
    shutdown.await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));
}

// Behaviour 6, timeout side.
#[tokio::test]
async fn six_shutdown_returns_at_its_timeout_with_a_document_lease_held() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let _held = document(&registry, &me);
    let started = std::time::Instant::now();
    world.gateway.shutdown(ms(200)).await;
    let took = started.elapsed();
    assert!(took >= ms(200) && took < ms(1_000), "took {took:?}");
}

// Behaviour 4.
#[tokio::test]
async fn four_logout_closes_both_kinds_of_that_session_only() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let other_tab = world.another_session(&me);

    let mut socket = world.connect(&me).await;
    let (_a1, mine) = document(&registry, &me);
    let (_a2, kept) = document(&registry, &other_tab);
    let mut mine_rx = mine.disconnect_rx();
    let kept_rx = kept.disconnect_rx();

    world.gateway.disconnect_session(me.session_id);
    socket.expect_error_close("unauthenticated", 4401).await;
    assert!(becomes_true(&mut mine_rx, ms(500)).await);
    assert!(!*kept_rx.borrow(), "another session of the same user stays");
}

// Behaviour 5.
#[tokio::test]
async fn five_deactivation_is_per_org_and_password_reset_is_everywhere() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let in_a = world.user(Uuid::now_v7(), OrgRole::Member);
    let in_b = in_other_org(&world, &in_a);

    let mut socket_b = world.connect(&in_b).await;
    let (_a1, lease_a) = document(&registry, &in_a);
    let (_a2, lease_b) = document(&registry, &in_b);
    let mut rx_a = lease_a.disconnect_rx();
    let mut rx_b = lease_b.disconnect_rx();

    world
        .gateway
        .disconnect_user(in_a.user_id, Some(in_a.org_id));
    assert!(
        becomes_true(&mut rx_a, ms(500)).await,
        "deactivated in org A"
    );
    assert!(!*rx_b.borrow(), "org B is untouched");
    assert!(
        socket_b.frame_within(ms(200)).await.is_none(),
        "the org B gateway socket stays open"
    );

    world.gateway.disconnect_user(in_a.user_id, None);
    assert!(
        becomes_true(&mut rx_b, ms(500)).await,
        "password reset reaches org B"
    );
    socket_b.expect_error_close("unauthenticated", 4401).await;
}

// Behaviour 5, a lease whose org changed is matched on its current org.
#[tokio::test]
async fn five_deactivation_matches_the_current_org_after_an_update() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let in_a = world.user(Uuid::now_v7(), OrgRole::Member);
    let moved = SessionContext {
        org_id: Uuid::now_v7(),
        ..in_a.clone()
    };
    let (_admission, lease) = document(&registry, &in_a);
    let mut rx = lease.disconnect_rx();
    assert!(!lease.update_session_and_is_disconnected(&moved));

    world
        .gateway
        .disconnect_user(in_a.user_id, Some(in_a.org_id));
    tokio::time::sleep(ms(50)).await;
    assert!(!*rx.borrow(), "no longer in org A");
    world
        .gateway
        .disconnect_user(in_a.user_id, Some(moved.org_id));
    assert!(becomes_true(&mut rx, ms(500)).await);
}

// Behaviour 7.
#[tokio::test]
async fn seven_an_update_after_a_disconnect_reports_it() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let (_admission, lease) = document(&registry, &me);
    world.gateway.disconnect_session(me.session_id);
    assert!(lease.update_session_and_is_disconnected(&me));
}

// Behaviour 8.
#[tokio::test]
async fn eight_revalidation_closes_a_revoked_document_lease_on_the_tick() {
    let world = World::new(GatewaySettings {
        revalidate_interval: ms(800),
        dependency_timeout: ms(300),
        ..fast()
    });
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let started = std::time::Instant::now();
    let (_admission, lease) = document(&registry, &me);
    let mut rx = lease.disconnect_rx();
    world.sessions.revoke(me.session_id);

    // 200 ms of slack each side for a loaded machine: not checked before 600 ms, closed by the
    // interval plus the dependency timeout (1,100 ms) plus slack.
    tokio::time::sleep(ms(600)).await;
    assert!(!*rx.borrow(), "nothing closes before the first interval");
    let left = ms(1_300).saturating_sub(started.elapsed());
    assert!(becomes_true(&mut rx, left).await, "closed on the tick");
}

// Behaviour 8, outage and refresh.
#[tokio::test]
async fn eight_an_outage_closes_nothing_and_an_active_check_sends_the_fresh_session() {
    let world = World::new(GatewaySettings {
        dependency_timeout: ms(300),
        ..fast()
    });
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let (_admission, lease) = document(&registry, &me);
    let rx = lease.disconnect_rx();
    let mut session_rx = lease.session_rx();
    assert_eq!(*session_rx.borrow_and_update(), me);

    world.sessions.unavailable.store(true, Ordering::SeqCst);
    tokio::time::sleep(ms(700)).await;
    assert!(!*rx.borrow(), "an unavailable session store closes nothing");

    world.sessions.unavailable.store(false, Ordering::SeqCst);
    world.sessions.set_role(me.session_id, OrgRole::Admin);
    let fresh = tokio::time::timeout(
        ms(1_000),
        session_rx.wait_for(|s| s.org_role == OrgRole::Admin),
    )
    .await
    .is_ok_and(|r| r.is_ok());
    assert!(fresh, "the fresh session arrives");

    // Sent on every tick, even unchanged, so a consumer can recheck permissions on it.
    session_rx.borrow_and_update();
    let tick = tokio::time::timeout(ms(1_000), session_rx.changed()).await;
    assert!(matches!(tick, Ok(Ok(()))));
}

// Behaviour 9.
#[tokio::test]
async fn nine_one_check_per_session_per_tick() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = registry_with(sessions.clone(), ms(300));
    let me = member(Uuid::now_v7());
    sessions.inner.add(&me);
    let leases: Vec<_> = (0..3).map(|_| document(&registry, &me)).collect();
    let mut ticks = leases[0].1.session_rx();
    ticks.borrow_and_update();
    for _ in 0..3 {
        let tick = tokio::time::timeout(ms(3_000), ticks.changed()).await;
        assert!(matches!(tick, Ok(Ok(()))));
    }
    // Three leases checked one by one would be at least 9 calls after three ticks; one more tick
    // may already be under way.
    let calls = sessions.calls.load(Ordering::SeqCst);
    assert!((3..=4).contains(&calls), "{calls} checks for one session");
}

// Behaviour 9, gateway leases are left to the gateway socket's own tick.
#[tokio::test]
async fn nine_gateway_leases_cause_no_registry_check() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = registry_with(sessions.clone(), ms(300));
    let on_gateway = member(Uuid::now_v7());
    let on_document = member(Uuid::now_v7());
    sessions.inner.add(&on_gateway);
    sessions.inner.add(&on_document);
    let admission = registry.admit(IP).unwrap();
    let _gateway_lease = registry
        .claim(&admission, SocketKind::Gateway, &on_gateway)
        .unwrap();
    let (_doc_admission, doc_lease) = document(&registry, &on_document);
    let mut ticks = doc_lease.session_rx();
    ticks.borrow_and_update();
    for _ in 0..2 {
        let tick = tokio::time::timeout(ms(3_000), ticks.changed()).await;
        assert!(matches!(tick, Ok(Ok(()))));
    }
    assert!(sessions.calls_for(on_document.session_id) >= 2);
    assert_eq!(sessions.calls_for(on_gateway.session_id), 0);
}

// Behaviour 6, a lease keeps the drain even after its admission dropped.
#[tokio::test]
async fn six_a_lease_outliving_its_admission_still_holds_the_drain() {
    let world = World::new(fast());
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let (admission, lease) = document(&registry, &me);
    drop(admission);
    let gateway = world.gateway.clone();
    let shutdown = tokio::spawn(async move { gateway.shutdown(Duration::from_secs(2)).await });
    tokio::time::sleep(ms(150)).await;
    assert!(!shutdown.is_finished(), "the lease is outstanding");
    drop(lease);
    tokio::time::timeout(Duration::from_secs(1), shutdown)
        .await
        .expect("shutdown returns once the lease drops")
        .unwrap();
}

// Behaviour 10.
#[tokio::test]
async fn ten_a_hung_check_does_not_hold_up_others_or_shutdown() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = registry_with(sessions.clone(), ms(100)); // checks are cut only after 5 s
    let stuck = member(Uuid::now_v7());
    let revoked = member(Uuid::now_v7());
    sessions.inner.add(&stuck);
    sessions.hanging.lock().unwrap().insert(stuck.session_id);

    let (stuck_admission, stuck_lease) = document(&registry, &stuck);
    let (revoked_admission, revoked_lease) = document(&registry, &revoked);
    let mut rx = revoked_lease.disconnect_rx();
    assert!(
        becomes_true(&mut rx, ms(1_000)).await,
        "the revoked session closes on the first tick while the other check hangs"
    );
    assert!(!*stuck_lease.disconnect_rx().borrow());

    drop((
        stuck_lease,
        revoked_lease,
        stuck_admission,
        revoked_admission,
    ));
    assert_eq!(sessions.hung_dropped.load(Ordering::SeqCst), 0);
    let started = std::time::Instant::now();
    registry.shutdown(Duration::from_secs(2)).await;
    assert!(started.elapsed() < ms(1_000), "shutdown waits for no check");
    let deadline = std::time::Instant::now() + ms(1_500);
    while sessions.hung_dropped.load(Ordering::SeqCst) == 0 {
        assert!(
            std::time::Instant::now() < deadline,
            "shutdown aborts the hung check long before its 5 s timeout"
        );
        tokio::time::sleep(ms(20)).await;
    }
}

// Behaviour 10, the cut side.
#[tokio::test]
async fn ten_a_hung_check_is_cut_at_the_dependency_timeout() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = SocketRegistry::new(
        RegistrySettings {
            revalidate_interval: ms(100),
            dependency_timeout: ms(150),
            ..RegistrySettings::default()
        },
        sessions.clone(),
    );
    let me = member(Uuid::now_v7());
    sessions.inner.add(&me);
    sessions.hanging.lock().unwrap().insert(me.session_id);
    let _held = document(&registry, &me);

    let started = std::time::Instant::now();
    assert_eq!(
        registry.check_session(me.session_id).await,
        Err(SessionCheckError::Unavailable)
    );
    assert!(started.elapsed() < ms(1_000));
    tokio::time::sleep(ms(700)).await;
    assert!(
        sessions.calls.load(Ordering::SeqCst) >= 3,
        "later ticks still run after a cut check"
    );
}

// Behaviour 11.
#[tokio::test]
async fn eleven_a_panicking_holder_frees_every_slot() {
    let world = World::new(GatewaySettings {
        max_pending_per_ip: 1,
        max_document_sockets_per_user: 1,
        ..fast()
    });
    let registry = world.gateway.registry().clone();
    let me = world.user(Uuid::now_v7(), OrgRole::Member);

    let in_task = registry.clone();
    let session = me.clone();
    let crashed = tokio::spawn(async move {
        let admission = in_task.admit(IP).unwrap();
        let _lease = in_task
            .claim(&admission, SocketKind::Document, &session)
            .unwrap();
        panic!("socket task crashed");
    })
    .await;
    assert!(crashed.unwrap_err().is_panic());

    let admission = registry.admit(IP).expect("the waiting slot is free");
    let lease = registry.claim(&admission, SocketKind::Document, &me);
    assert!(lease.is_ok(), "the per-user slot is free");
    drop(lease);
    drop(admission);
    let started = std::time::Instant::now();
    world.gateway.shutdown(Duration::from_secs(2)).await;
    assert!(started.elapsed() < ms(1_000), "the drain is free");
}

// Behaviour 12.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn twelve_concurrent_claims_never_pass_the_cap() {
    for round in 0..20 {
        let sessions = Arc::new(CountingSessions::default());
        let registry = fast_registry(sessions.clone());
        let me = member(Uuid::now_v7());
        sessions.inner.add(&me);
        let barrier = Arc::new(Barrier::new(48));
        let mut tasks = Vec::new();
        for n in 0..48u8 {
            let registry = registry.clone();
            let barrier = barrier.clone();
            let me = me.clone();
            tasks.push(tokio::spawn(async move {
                let ip = IpAddr::V4(Ipv4Addr::new(10, 9, 0, n));
                let admission = registry.admit(ip).unwrap();
                barrier.wait().await;
                let lease = registry.claim(&admission, SocketKind::Document, &me);
                (admission, lease)
            }));
        }
        let mut held = Vec::new();
        for task in tasks {
            held.push(task.await.unwrap());
        }
        let won = held.iter().filter(|(_, lease)| lease.is_ok()).count();
        assert_eq!(won, 32, "round {round}");
    }
}

// Behaviour 8, the revalidator comes back after it ran out of leases.
#[tokio::test]
async fn eight_revalidation_resumes_for_a_lease_claimed_after_all_others_left() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = fast_registry(sessions.clone());
    let me = member(Uuid::now_v7());
    sessions.inner.add(&me);
    for _ in 0..5 {
        let held = document(&registry, &me);
        tokio::time::sleep(ms(30)).await;
        drop(held);
    }
    tokio::time::sleep(ms(250)).await; // the task finds no lease and exits
    let revoked = member(Uuid::now_v7());
    let (_admission, lease) = document(&registry, &revoked);
    let mut rx = lease.disconnect_rx();
    assert!(becomes_true(&mut rx, ms(1_500)).await);
}

// Behaviour 5, a lease whose org a revalidation moved is matched on its new org.
#[tokio::test]
async fn five_deactivation_matches_the_org_a_revalidation_moved_to() {
    let world = World::new(GatewaySettings {
        dependency_timeout: ms(300),
        ..fast()
    });
    let registry = world.gateway.registry().clone();
    let in_a = world.user(Uuid::now_v7(), OrgRole::Member);
    let moved = SessionContext {
        org_id: Uuid::now_v7(),
        ..in_a.clone()
    };
    let (_admission, lease) = document(&registry, &in_a);
    let mut rx = lease.disconnect_rx();
    let mut session_rx = lease.session_rx();
    world.sessions.add(&moved); // same session id, now in org B

    // `is_ok_and` drops the `watch::Ref` at once: holding it would block the registry's next send.
    let arrived =
        tokio::time::timeout(ms(2_000), session_rx.wait_for(|s| s.org_id == moved.org_id))
            .await
            .is_ok_and(|r| r.is_ok());
    assert!(arrived, "the revalidation moved the lease");
    world
        .gateway
        .disconnect_user(in_a.user_id, Some(in_a.org_id));
    tokio::time::sleep(ms(50)).await;
    assert!(!*rx.borrow(), "no longer in org A");
    world
        .gateway
        .disconnect_user(in_a.user_id, Some(moved.org_id));
    assert!(becomes_true(&mut rx, ms(500)).await);
}

// Behaviour 6, shutdown is remembered even when no socket or lease is open to hear it.
#[tokio::test]
async fn six_shutdown_is_remembered_with_no_socket_open() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = fast_registry(sessions);
    registry.shutdown(Duration::ZERO).await;
    assert!(registry.is_shutting_down());
    assert!(*registry.subscribe_shutdown().borrow());
    assert!(matches!(registry.admit(IP), Err(AdmitError::ShuttingDown)));
}

// Behaviour 4, one consumer that keeps a `watch::Ref` alive cannot stall logout for anyone else:
// the registry never sends on a lease's channel while it holds its own lock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn four_a_held_borrow_on_one_lease_does_not_stall_logout_of_others() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = fast_registry(sessions.clone());
    let slow = member(Uuid::now_v7());
    let other = member(Uuid::now_v7());
    sessions.inner.add(&slow);
    sessions.inner.add(&other);
    let (_a1, slow_lease) = document(&registry, &slow);
    let (_a2, other_lease) = document(&registry, &other);
    let mut other_rx = other_lease.disconnect_rx();

    let held = slow_lease.session_rx();
    let (borrowed_tx, borrowed_rx) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        let guard = held.borrow();
        borrowed_tx.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(1_500));
        drop(guard);
    });
    borrowed_rx.recv().unwrap();
    tokio::time::sleep(ms(250)).await; // a tick now tries to send the fresh session to `slow`

    let in_task = registry.clone();
    let session_id = other.session_id;
    let logout = tokio::task::spawn_blocking(move || in_task.disconnect_session(session_id));
    let returned = tokio::time::timeout(ms(500), logout).await;
    assert!(
        matches!(returned, Ok(Ok(()))),
        "logout of another session returns at once"
    );
    assert!(becomes_true(&mut other_rx, ms(500)).await);
    holder.join().unwrap();
}

/// Holds a borrow of `rx` on a plain thread for 1.5 s; returns once the borrow is taken.
fn hold_borrow<T: Send + Sync + 'static>(rx: watch::Receiver<T>) -> std::thread::JoinHandle<()> {
    let (borrowed_tx, borrowed_rx) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        let guard = rx.borrow();
        borrowed_tx.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(1_500));
        drop(guard);
    });
    borrowed_rx.recv().unwrap();
    holder
}

/// `admit` from another address answers within 500 ms, whatever it answers.
async fn admit_answers(registry: &Arc<SocketRegistry>) -> bool {
    let in_task = registry.clone();
    let other_ip = IpAddr::V4(Ipv4Addr::new(10, 8, 0, 1));
    let admit = tokio::task::spawn_blocking(move || in_task.admit(other_ip).is_ok());
    matches!(tokio::time::timeout(ms(500), admit).await, Ok(Ok(_)))
}

// Behaviour 4, a logout whose own receiver is borrowed waits for that borrow, but not under the
// registry lock: everyone else can still connect.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn four_a_blocked_logout_send_does_not_hold_the_registry() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = registry_with(sessions.clone(), ms(60_000));
    let me = member(Uuid::now_v7());
    sessions.inner.add(&me);
    let (_admission, lease) = document(&registry, &me);
    let holder = hold_borrow(lease.disconnect_rx());

    let in_task = registry.clone();
    let session_id = me.session_id;
    let logout = tokio::task::spawn_blocking(move || in_task.disconnect_session(session_id));
    tokio::time::sleep(ms(100)).await;
    assert!(
        admit_answers(&registry).await,
        "admit is not stuck behind the logout"
    );
    holder.join().unwrap();
    logout.await.unwrap();
    assert!(*lease.disconnect_rx().borrow());
}

// Behaviour 6, the same for shutdown.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn six_a_blocked_shutdown_send_does_not_hold_the_registry() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = registry_with(sessions.clone(), ms(60_000));
    let holder = hold_borrow(registry.subscribe_shutdown());

    let in_task = registry.clone();
    let shutdown = tokio::spawn(async move { in_task.shutdown(ms(50)).await });
    tokio::time::sleep(ms(100)).await;
    assert!(
        admit_answers(&registry).await,
        "admit is not stuck behind shutdown"
    );
    holder.join().unwrap();
    shutdown.await.unwrap();
    assert!(registry.is_shutting_down());
}

// Behaviour 8 with a hung neighbour: one session's check that hangs until its timeout does not delay
// the next check of any other session; every tick checks each session that has no check in flight.
#[tokio::test]
async fn eight_a_hung_check_does_not_delay_the_next_tick_for_other_sessions() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = registry_with(sessions.clone(), ms(200)); // checks are cut only after 5 s
    let stuck = member(Uuid::now_v7());
    let me = member(Uuid::now_v7());
    sessions.inner.add(&stuck);
    sessions.inner.add(&me);
    sessions.hanging.lock().unwrap().insert(stuck.session_id);
    let (_a1, _stuck_lease) = document(&registry, &stuck);
    let (_a2, lease) = document(&registry, &me);
    let mut ticks = lease.session_rx();
    ticks.borrow_and_update();
    let first = tokio::time::timeout(ms(2_000), ticks.changed()).await;
    assert!(
        matches!(first, Ok(Ok(()))),
        "my session is checked on the first tick"
    );

    let revoked_at = std::time::Instant::now();
    sessions.inner.revoke(me.session_id);
    let mut rx = lease.disconnect_rx();
    assert!(
        becomes_true(&mut rx, ms(700)).await,
        "closed on the next tick, not after the stuck check's 5 s timeout"
    );
    assert!(revoked_at.elapsed() < ms(700));
    let stuck_checks = sessions.calls_for(stuck.session_id);
    assert_eq!(
        stuck_checks, 1,
        "a session with a check in flight is not checked again"
    );
}

// Behaviour 8 with a careless consumer: a borrow held on one lease's channels delays only that
// lease, never the revalidation of another session.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn eight_a_held_borrow_on_one_lease_does_not_delay_revalidation_of_others() {
    let sessions = Arc::new(CountingSessions::default());
    let registry = fast_registry(sessions.clone()); // 100 ms interval
    let careless = member(Uuid::now_v7());
    let me = member(Uuid::now_v7());
    sessions.inner.add(&careless);
    sessions.inner.add(&me);
    let (_a1, careless_lease) = document(&registry, &careless);
    let (_a2, lease) = document(&registry, &me);
    let mut rx = lease.disconnect_rx();

    let session_holder = hold_borrow(careless_lease.session_rx());
    let disconnect_holder = hold_borrow(careless_lease.disconnect_rx());
    tokio::time::sleep(ms(250)).await; // ticks now try to send to the held channels
    sessions.inner.revoke(careless.session_id);
    sessions.inner.revoke(me.session_id);
    assert!(
        becomes_true(&mut rx, ms(600)).await,
        "closed on the next tick while another lease's channels are borrowed"
    );
    session_holder.join().unwrap();
    disconnect_holder.join().unwrap();
}
