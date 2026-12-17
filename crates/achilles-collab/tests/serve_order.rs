#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A queue that never gets empty must not starve reading, pings or the idle clock (W4-3,
//! second review): with a slow transport and updates arriving faster than they can be
//! written, the viewer still gets its pings, answers them, and stays.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::protocol::{
    ClientFrame, ServerFrame, decode_server_frame, encode_client_frame,
};
use achilles_collab::run_document_socket;
use achilles_collab::transport::{
    BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed,
};
use serde_json::json;
use support::{EMPTY_STATE_VECTOR, GENERATION, Harness, IP, ORIGIN, Peer};
use tokio::sync::mpsc;
use tokio::time::Instant;

/// How long every send to the viewer takes.
const SEND_DELAY: Duration = Duration::from_millis(15);

struct DelayedTransport {
    inbound: mpsc::UnboundedReceiver<DocInbound>,
    outbound: mpsc::UnboundedSender<DocOutbound>,
}

impl DocTransport for DelayedTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move { self.inbound.recv().await })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        let outbound = self.outbound.clone();
        Box::pin(async move {
            tokio::time::sleep(SEND_DELAY).await;
            outbound.send(frame).await.map_err(|_| TransportClosed)
        })
    }
}

fn generous() -> CollabConfig {
    CollabConfig {
        idle_timeout: Duration::from_secs(30),
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    }
}

#[tokio::test(start_paused = true)]
async fn a_slow_viewer_with_a_never_empty_queue_still_gets_pings_and_stays() {
    let h = Harness::with_config(generous());
    let viewer = h.member(DocRole::Editor, "Viewer");
    let editor = h.member(DocRole::Editor, "Editor");

    let (inbound_tx, inbound_rx) = mpsc::unbounded_channel();
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel();
    let mut transport = DelayedTransport {
        inbound: inbound_rx,
        outbound: outbound_tx,
    };
    let admission = h.registry.admit(IP).expect("the registry admits");
    tokio::spawn({
        let manager = Arc::clone(&h.manager);
        let registry = Arc::clone(&h.registry);
        let tickets = Arc::clone(&h.tickets);
        let asset = h.asset;
        async move {
            run_document_socket(
                manager,
                &mut transport,
                registry,
                admission,
                tickets,
                asset,
                ORIGIN.to_owned(),
            )
            .await;
        }
    });
    let ticket = support::issue_ticket(&h.tickets, &viewer, h.asset);
    inbound_tx
        .send(DocInbound::Text(
            json!({ "type": "auth", "ticket": ticket }).to_string(),
        ))
        .expect("the socket is waiting");
    inbound_tx
        .send(DocInbound::Binary(encode_client_frame(
            &ClientFrame::Hello {
                generation: GENERATION,
                state_vector: EMPTY_STATE_VECTOR.to_vec(),
            },
        )))
        .expect("the socket is waiting");
    h.settle().await;

    let mut editor_client = h.open(&editor);
    editor_client.expect_sync().await;

    let peer = Peer::new(7);
    let start = Instant::now();
    let mut pings = 0_usize;
    let mut updates = 0_usize;
    let mut round = 0_usize;
    // Updates arrive faster than the viewer can write them, round after round, past the
    // 25 s ping and the 30 s idle deadline.
    while start.elapsed() < Duration::from_secs(40) {
        for _ in 0..10 {
            editor_client.update(GENERATION, peer.paragraph(&format!("p{round}")));
            round += 1;
        }
        tokio::time::advance(Duration::from_millis(100)).await;
        h.settle().await;
        while let Ok(message) = outbound_rx.try_recv() {
            match message {
                DocOutbound::Ping => {
                    pings += 1;
                    inbound_tx
                        .send(DocInbound::Pong)
                        .expect("the viewer socket is reading");
                }
                DocOutbound::Binary(bytes) => {
                    match decode_server_frame(&bytes).expect("a valid server frame") {
                        ServerFrame::Update { .. } => updates += 1,
                        ServerFrame::Sync { .. } | ServerFrame::Ack { .. } => {}
                        other => panic!("unexpected frame for the viewer: {other:?}"),
                    }
                }
                DocOutbound::Close { code, .. } => {
                    panic!(
                        "the viewer was closed {code} at {start_elapsed:?}",
                        start_elapsed = start.elapsed()
                    )
                }
                DocOutbound::Text(_) => {}
            }
        }
    }
    assert!(
        pings >= 1,
        "the viewer got a ping at 25 s despite the backlog"
    );
    assert!(
        updates >= 10,
        "the viewer kept receiving updates, got {updates}"
    );
}
