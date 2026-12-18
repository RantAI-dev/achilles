#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A socket-side close drops the frames queued in front of it (W4-3, third review): on a slow
//! link the queued broadcasts and the ERROR frame plus close share one 1 s deadline, so keeping
//! the queue would lose the close and the peer would see 1006 instead of the real code. The
//! transport takes 400 ms per send; six broadcasts queue behind the first, then a text frame
//! closes the socket 4400.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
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

/// A transport whose every send takes `delay`, as a slow link's would.
struct SlowTransport {
    inbound: mpsc::UnboundedReceiver<DocInbound>,
    outbound: mpsc::UnboundedSender<DocOutbound>,
    delay: Duration,
}

impl DocTransport for SlowTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move { self.inbound.recv().await })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        let delay = self.delay;
        let outbound = self.outbound.clone();
        Box::pin(async move {
            tokio::time::sleep(delay).await;
            outbound.send(frame).map_err(|_| TransportClosed)
        })
    }
}

/// One joined (Ada's) socket on the slow transport, with its ends in the test's hands.
struct SlowSocket {
    inbound: mpsc::UnboundedSender<DocInbound>,
    outbound: mpsc::UnboundedReceiver<DocOutbound>,
}

async fn joined_slow_socket(h: &Harness, session: &SessionContext) -> SlowSocket {
    let (inbound_tx, inbound_rx) = mpsc::unbounded_channel();
    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel();
    let transport = SlowTransport {
        inbound: inbound_rx,
        outbound: outbound_tx,
        delay: Duration::from_millis(400),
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
                transport,
                registry,
                admission,
                tickets,
                asset,
                ORIGIN.to_owned(),
            )
            .await;
        }
    });
    let ticket = support::issue_ticket(&h.tickets, session, h.asset);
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
    SlowSocket {
        inbound: inbound_tx,
        outbound: outbound_rx,
    }
}

/// The next frame the slow socket sends, within a generous real-time bound.
async fn next_kind(socket: &mut SlowSocket) -> Option<String> {
    match tokio::time::timeout(Duration::from_secs(5), socket.outbound.recv()).await {
        Ok(Some(DocOutbound::Binary(bytes))) => {
            let frame = decode_server_frame(&bytes).expect("a valid server frame");
            Some(
                match frame {
                    ServerFrame::Sync { .. } => "Sync",
                    ServerFrame::Update { .. } => "Update",
                    ServerFrame::Ack { .. } => "Ack",
                    ServerFrame::Awareness { .. } => "Awareness",
                    ServerFrame::Error { .. } => "Error",
                }
                .to_owned(),
            )
        }
        Ok(Some(DocOutbound::Close { code, .. })) => Some(format!("Close({code})")),
        Ok(Some(DocOutbound::Ping | DocOutbound::Text(_))) => None,
        Ok(None) | Err(_) => None,
    }
}

/// The kinds of the frames the slow socket sends until its close, the close last.
async fn kinds_until_close(socket: &mut SlowSocket) -> Vec<String> {
    let mut kinds = Vec::new();
    loop {
        match next_kind(socket).await {
            Some(kind) => {
                let done = kind.starts_with("Close");
                kinds.push(kind);
                if done {
                    return kinds;
                }
            }
            None => return kinds,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_socket_close_drops_the_broadcasts_queued_in_front_of_it() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_socket = joined_slow_socket(&h, &ada).await;
    assert_eq!(next_kind(&mut ada_socket).await.as_deref(), Some("Sync"));

    let mut bob_client = h.open(&bob);
    bob_client.expect_sync().await;

    // Six broadcasts queue in Ada's outbox behind the first, whose slow send is under way.
    let peer = Peer::new(2);
    for index in 0..6 {
        bob_client.update(GENERATION, peer.paragraph(&format!("u{index}")));
        assert_eq!(bob_client.expect_ack().await, index + 1);
    }

    // A text frame is not a frame a joined client may send: ERROR and Close(4400) follow,
    // after at most the one broadcast whose send was already under way.
    ada_socket
        .inbound
        .send(DocInbound::Text("not a client frame".to_owned()))
        .expect("the socket is waiting");
    // The rule is at most one Update, then Error, then Close(4400): whether the one
    // broadcast whose send was under way finishes inside the budget depends on the machine,
    // but a second queued Update going out breaks the rule on every machine.
    let kinds = kinds_until_close(&mut ada_socket).await;
    let expected: &[&str] = match kinds
        .iter()
        .filter(|kind| kind.as_str() == "Update")
        .count()
    {
        0 => &["Error", "Close(4400)"],
        1 => &["Update", "Error", "Close(4400)"],
        updates => panic!("{updates} Updates went out before the close; kinds: {kinds:?}"),
    };
    assert_eq!(
        kinds, expected,
        "at most one Update, then Error, then Close(4400)"
    );

    // A disconnect after that close writes no document frame after it.
    h.registry.disconnect_user(ada.user_id, None);
    if let Ok(Some(frame)) =
        tokio::time::timeout(Duration::from_secs(1), ada_socket.outbound.recv()).await
    {
        panic!("a frame was written after the close: {frame:?}");
    }
}
