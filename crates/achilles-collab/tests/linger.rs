#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
//! What a document socket still holds while its transport waits for the client's own close: no slot of
//! its person and no room. Only one that was never authenticated keeps its waiting slot.
//! Written before the build; do not edit to make a test pass.

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::socket::run_document_socket;
use achilles_collab::transport::{
    BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed,
};
use achilles_realtime::registry::RegistrySettings;
use support::transport::{ChanTransport, pair};
use support::{Client, Harness, Next, WAIT};
use tokio::sync::Notify;
use tokio::time::Instant;

/// The in-memory transport, whose linger waits until the test lets it go.
struct Lingering {
    inner: ChanTransport,
    lingers: Arc<AtomicUsize>,
    release: Arc<Notify>,
}

impl DocTransport for Lingering {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        self.inner.recv()
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        self.inner.send(frame)
    }

    fn linger(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.lingers.fetch_add(1, Ordering::SeqCst);
            self.release.notified().await;
        })
    }
}

/// One socket on a lingering transport, with its linger count and its release.
fn connect(h: &Harness) -> (Client, Arc<AtomicUsize>, Arc<Notify>) {
    let ends = pair();
    let (lingers, release) = (Arc::new(AtomicUsize::new(0)), Arc::new(Notify::new()));
    let transport = Lingering {
        inner: ends.transport,
        lingers: Arc::clone(&lingers),
        release: Arc::clone(&release),
    };
    let task = tokio::spawn(run_document_socket(
        Arc::clone(&h.manager),
        transport,
        Arc::clone(&h.registry),
        h.registry.admit(support::IP).unwrap(),
        Arc::clone(&h.tickets),
        h.asset,
        support::ORIGIN.to_owned(),
    ));
    let client = Client::new(ends.inbound, ends.outbound, ends.gate, task);
    (client, lingers, release)
}

#[tokio::test(start_paused = true)]
async fn a_socket_that_lingers_has_freed_its_slot() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut held = Vec::new();
    for _ in 0..31 {
        let mut client = h.open(&session);
        client.expect_sync().await;
        held.push(client);
    }
    let (mut last, lingers, release) = connect(&h);
    last.auth(&h.ticket_for(&session, h.asset));
    last.hello(support::GENERATION, support::EMPTY_STATE_VECTOR.to_vec());
    last.expect_sync().await;
    assert_eq!(lingers.load(Ordering::SeqCst), 0);
    // A frame the protocol does not allow ends it with 4400.
    last.send_text("not a document frame");
    last.expect_close(4400).await;
    h.settle().await;
    assert_eq!(lingers.load(Ordering::SeqCst), 1);

    let mut next = h.open(&session);
    next.expect_sync().await;
    release.notify_one();
    assert!(matches!(last.next(WAIT).await, Next::Gone));
}

#[tokio::test(start_paused = true)]
async fn a_refused_socket_lingers_too() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let (mut late, lingers, release) = connect(&h);
    late.auth(&h.ticket_for(&session, h.asset));
    late.hello(
        support::GENERATION + 1,
        support::EMPTY_STATE_VECTOR.to_vec(),
    );
    late.expect_close(4409).await;
    h.settle().await;
    assert_eq!(lingers.load(Ordering::SeqCst), 1);
    release.notify_one();
    assert!(matches!(late.next(WAIT).await, Next::Gone));
}

#[tokio::test(start_paused = true)]
async fn a_socket_that_was_never_authenticated_counts_as_waiting_until_it_is_gone() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let (mut refused, lingers, release) = connect(&h);
    refused.auth("not a ticket");
    refused.expect_close(4401).await;
    h.settle().await;
    assert_eq!(lingers.load(Ordering::SeqCst), 1);

    // An authenticated socket that lingers has given its waiting slot back.
    let (mut late, late_lingers, _late_release) = connect(&h);
    late.auth(&h.ticket_for(&session, h.asset));
    late.hello(
        support::GENERATION + 1,
        support::EMPTY_STATE_VECTOR.to_vec(),
    );
    late.expect_close(4409).await;
    h.settle().await;
    assert_eq!(late_lingers.load(Ordering::SeqCst), 1);

    let limit = RegistrySettings::default().max_pending_per_ip;
    let mut waiting = Vec::new();
    while let Ok(admission) = h.registry.admit(support::IP) {
        waiting.push(admission);
    }
    assert_eq!(waiting.len(), limit - 1);
    release.notify_one();
    assert!(matches!(refused.next(WAIT).await, Next::Gone));
    assert!(h.registry.admit(support::IP).is_ok());
}

#[tokio::test(start_paused = true)]
async fn only_so_many_sockets_linger_at_once() {
    let h = Harness::with_config(CollabConfig {
        max_lingering: 1,
        ..CollabConfig::default()
    });
    let (mut first, first_lingers, release) = connect(&h);
    first.auth("not a ticket");
    first.expect_close(4401).await;
    h.settle().await;
    assert_eq!(first_lingers.load(Ordering::SeqCst), 1);

    let (mut second, second_lingers, _second_release) = connect(&h);
    second.auth("not a ticket");
    second.expect_close(4401).await;
    assert!(matches!(second.next(WAIT).await, Next::Gone));
    assert_eq!(second_lingers.load(Ordering::SeqCst), 0);

    release.notify_one();
    assert!(matches!(first.next(WAIT).await, Next::Gone));
    let (mut third, third_lingers, _third_release) = connect(&h);
    third.auth("not a ticket");
    third.expect_close(4401).await;
    h.settle().await;
    assert_eq!(third_lingers.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_shutdown_does_not_wait_for_a_socket_that_lingers() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let (mut late, lingers, _release) = connect(&h);
    late.auth(&h.ticket_for(&session, h.asset));
    late.hello(
        support::GENERATION + 1,
        support::EMPTY_STATE_VECTOR.to_vec(),
    );
    late.expect_close(4409).await;
    h.settle().await;
    assert_eq!(lingers.load(Ordering::SeqCst), 1);
    let begun = Instant::now();
    h.registry.shutdown(WAIT).await;
    assert!(begun.elapsed() < WAIT, "{:?}", begun.elapsed());
}
