#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 7: the socket writer. Every write has a timeout. While a write is pending, a
//! disconnect, a shutdown or a room close gives the send under way a short budget to finish;
//! frames still queued behind it are dropped, and the close is written once it has finished
//! (or not at all if it has not).

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use support::{Client, GENERATION, Harness, Next, Peer, WAIT};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// The kinds of everything the socket sends until it closes: "update", "error", "close:<code>".
async fn until_close(client: &mut Client) -> Vec<String> {
    let mut kinds = Vec::new();
    loop {
        match client.next(WAIT).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                let frame = decode_server_frame(&bytes).expect("a valid server frame");
                kinds.push(match frame {
                    ServerFrame::Update { .. } => "update".to_owned(),
                    ServerFrame::Error { .. } => "error".to_owned(),
                    other => format!("{other:?}"),
                });
            }
            Next::Message(DocOutbound::Close { code, .. }) => {
                kinds.push(format!("close:{code}"));
                return kinds;
            }
            Next::Message(DocOutbound::Ping | DocOutbound::Text(_)) => {}
            Next::Silent => panic!("no close within {WAIT:?}; saw {kinds:?}"),
            Next::Gone => panic!("the socket ended without its close; saw {kinds:?}"),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_disconnect_finishes_the_send_under_way_then_writes_the_close() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    // Bob stops reading: his socket's writes wait at the gate with frames queued behind them.
    bob_client.stall();
    let peer = Peer::new(1);
    for _ in 0..5 {
        ada_client.update(GENERATION, peer.paragraph("queued"));
        ada_client.expect_ack().await;
    }
    h.registry.disconnect_user(bob.user_id, None);
    h.settle().await;
    bob_client.resume();
    let kinds = until_close(&mut bob_client).await;
    assert_eq!(
        kinds,
        vec![
            "update".to_owned(),
            "error".to_owned(),
            "close:4401".to_owned()
        ],
        "the send under way finished within its budget; the queued rest were dropped"
    );
}

#[tokio::test(start_paused = true)]
async fn a_registry_shutdown_finishes_the_send_under_way_then_closes_1001() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    bob_client.stall();
    ada_client.update(GENERATION, Peer::new(1).paragraph("queued"));
    ada_client.expect_ack().await;
    let registry = Arc::clone(&h.registry);
    tokio::spawn(async move { registry.shutdown(Duration::from_secs(60)).await });
    h.settle().await;
    bob_client.resume();
    let kinds = until_close(&mut bob_client).await;
    assert_eq!(kinds, vec!["update".to_owned(), "close:1001".to_owned()]);
}

#[tokio::test(start_paused = true)]
async fn a_write_that_never_completes_ends_the_socket_after_the_write_timeout() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    bob_client.stall();
    ada_client.update(GENERATION, Peer::new(1).paragraph("stuck"));
    ada_client.expect_ack().await;
    let started = tokio::time::Instant::now();
    match bob_client.next(WAIT).await {
        Next::Gone => {}
        other => panic!("expected the socket to end after its write timeout, got {other:?}"),
    }
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "the socket ended after {}",
        started.elapsed().as_secs()
    );
}

/// Fix 8: the server pings every 25 s, and any inbound message (a pong included) resets the
/// 90 s idle timer. A viewer that only reads and answers pings stays connected well past 90 s.
#[tokio::test(start_paused = true)]
async fn a_viewer_that_only_reads_and_answers_pings_stays_connected_past_the_idle_timeout() {
    let h = Harness::new();
    let vic = h.member(DocRole::Viewer, "Vic");
    let mut vic_client = joined(&h, &vic).await;
    for _ in 0..5 {
        tokio::time::advance(Duration::from_secs(26)).await;
        h.settle().await;
        match vic_client.next_raw(WAIT).await {
            Next::Message(DocOutbound::Ping) => vic_client.pong(),
            other => panic!("expected a ping at each 25 s tick, got {other:?}"),
        }
    }
    // Ada joins only now, so her own idle timer is fresh when she writes.
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("still here"));
    assert_eq!(ada_client.expect_ack().await, 1);
    vic_client.expect_update().await;
}
