#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A send under way gets a short budget to finish when a disconnect or shutdown arrives
//! (W4-3, second review): the close follows a finished send, and nothing is written after a
//! send the budget gave up on. The transport records every send's start and end, and fails
//! the test if a send starts after one was dropped half-way.

mod support;

use std::sync::{Arc, Mutex};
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
use support::{Client, EMPTY_STATE_VECTOR, GENERATION, Harness, IP, ORIGIN, Peer};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

#[derive(Default)]
struct LogState {
    events: Vec<String>,
    dropped: bool,
    violated: bool,
}

struct Guard {
    log: Arc<Mutex<LogState>>,
    done: bool,
}

impl Drop for Guard {
    fn drop(&mut self) {
        if !self.done {
            let mut log = self.log.lock().unwrap();
            log.dropped = true;
            log.events.push("dropped".to_owned());
        }
    }
}

struct RecordingTransport {
    inbound: mpsc::UnboundedReceiver<DocInbound>,
    log: Arc<Mutex<LogState>>,
    gate: watch::Sender<bool>,
}

fn label(frame: &DocOutbound) -> String {
    match frame {
        DocOutbound::Binary(bytes) => {
            let frame = decode_server_frame(bytes).expect("a valid server frame");
            match frame {
                ServerFrame::Sync { .. } => "Sync",
                ServerFrame::Update { .. } => "Update",
                ServerFrame::Ack { .. } => "Ack",
                ServerFrame::Awareness { .. } => "Awareness",
                ServerFrame::Error { .. } => "Error",
            }
            .to_owned()
        }
        DocOutbound::Close { code, .. } => format!("Close({code})"),
        DocOutbound::Ping => "Ping".to_owned(),
        DocOutbound::Text(_) => "Text".to_owned(),
    }
}

impl DocTransport for RecordingTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move { self.inbound.recv().await })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        let label = label(&frame);
        {
            let mut log = self.log.lock().unwrap();
            if log.dropped {
                log.violated = true;
            }
            log.events.push(format!("start {label}"));
        }
        let log = Arc::clone(&self.log);
        let mut gate = self.gate.subscribe();
        Box::pin(async move {
            let mut guard = Guard {
                log: Arc::clone(&log),
                done: false,
            };
            let _ = gate.wait_for(|open| *open).await;
            guard.done = true;
            drop(guard);
            log.lock().unwrap().events.push(format!("end {label}"));
            Ok(())
        })
    }
}

/// One joined socket on a recording transport: its task, the log of its sends, the gate its
/// sends wait on, and the channel it reads from.
struct JoinedSocket {
    task: JoinHandle<()>,
    log: Arc<Mutex<LogState>>,
    gate: watch::Sender<bool>,
}

impl JoinedSocket {
    fn events(&self) -> Vec<String> {
        self.log.lock().unwrap().events.clone()
    }

    fn set_gate(&self, open: bool) {
        self.gate.send_replace(open);
    }
}

async fn joined_socket(h: &Harness, session: &SessionContext) -> JoinedSocket {
    let (inbound_tx, inbound_rx) = mpsc::unbounded_channel();
    let log = Arc::new(Mutex::new(LogState::default()));
    let (gate_tx, _) = watch::channel(true);
    let transport = RecordingTransport {
        inbound: inbound_rx,
        log: Arc::clone(&log),
        gate: gate_tx.clone(),
    };
    let admission = h.registry.admit(IP).expect("the registry admits");
    let task = tokio::spawn({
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
    // The sender stays alive for the test's life, or the socket would read the peer as gone.
    std::mem::forget(inbound_tx);
    let socket = JoinedSocket {
        task,
        log,
        gate: gate_tx,
    };
    wait_for_event(&socket, "end Sync").await;
    socket
}

async fn wait_for_event(socket: &JoinedSocket, want: &str) {
    for _ in 0..10_000 {
        if socket.events().iter().any(|event| event == want) {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!(
        "{want:?} never happened; events so far {:?}",
        socket.events()
    );
}

async fn wait_finished(task: &JoinHandle<()>) {
    for _ in 0..10_000 {
        if task.is_finished() {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("the socket task never finished");
}

/// Ada joined on the recording transport, Bob joined beside her; a broadcast update is stuck
/// in Ada's gated send.
async fn stalled_update(h: &Harness) -> (JoinedSocket, Client) {
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let socket = joined_socket(h, &ada).await;
    let mut bob_client = h.open(&bob);
    bob_client.expect_sync().await;
    socket.set_gate(false);
    bob_client.update(GENERATION, Peer::new(2).paragraph("hello"));
    wait_for_event(&socket, "start Update").await;
    (socket, bob_client)
}

#[tokio::test(start_paused = true)]
async fn a_send_that_misses_the_close_budget_is_dropped_and_nothing_follows_it() {
    let h = Harness::new();
    let (socket, _bob) = stalled_update(&h).await;

    let registry = Arc::clone(&h.registry);
    tokio::spawn(async move { registry.shutdown(Duration::from_secs(60)).await });
    h.settle().await;
    tokio::time::advance(Duration::from_secs(2)).await;
    h.settle().await;
    wait_finished(&socket.task).await;

    let (events, violated) = {
        let log = socket.log.lock().unwrap();
        (log.events.clone(), log.violated)
    };
    assert!(events.iter().any(|event| event == "dropped"), "{events:?}");
    assert!(
        !violated,
        "a send started after one was dropped: {events:?}"
    );

    socket.set_gate(true);
    h.settle().await;
    let events = socket.events();
    let violated = socket.log.lock().unwrap().violated;
    assert!(!violated, "nothing was written after the drop: {events:?}");
    let dropped_at = events.iter().position(|event| event == "dropped").unwrap();
    assert!(
        events[dropped_at..]
            .iter()
            .all(|event| !event.starts_with("start")),
        "no send starts after the dropped one: {events:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_send_that_finishes_within_the_budget_is_followed_by_the_close() {
    let h = Harness::new();
    let (socket, _bob) = stalled_update(&h).await;

    let registry = Arc::clone(&h.registry);
    tokio::spawn(async move { registry.shutdown(Duration::from_secs(60)).await });
    for _ in 0..200 {
        tokio::task::yield_now().await;
    }
    socket.set_gate(true);
    wait_finished(&socket.task).await;

    let events = socket.events();
    let at = |want: &str| {
        events
            .iter()
            .position(|event| event == want)
            .unwrap_or_else(|| panic!("{want:?} missing from {events:?}"))
    };
    assert!(at("start Update") < at("end Update"), "{events:?}");
    assert!(at("end Update") < at("start Close(1001)"), "{events:?}");
    assert!(
        at("start Close(1001)") < at("end Close(1001)"),
        "{events:?}"
    );
    let log = socket.log.lock().unwrap();
    assert!(!log.violated && !log.dropped, "{events:?}");
}

#[tokio::test(start_paused = true)]
async fn a_room_close_gives_the_send_its_budget_and_drops_the_transport_after_it() {
    let h = Harness::new();
    let (socket, _bob) = stalled_update(&h).await;

    // The room closes Ada (4409) while her send is stuck; the gate stays shut past the budget.
    h.manager.close_asset(h.asset).await;
    tokio::time::advance(Duration::from_secs(2)).await;
    wait_finished(&socket.task).await;

    let (events, violated) = {
        let log = socket.log.lock().unwrap();
        (log.events.clone(), log.violated)
    };
    assert!(events.iter().any(|event| event == "dropped"), "{events:?}");
    assert!(
        !violated,
        "a send started after one was dropped: {events:?}"
    );
    let dropped_at = events.iter().position(|event| event == "dropped").unwrap();
    assert!(
        events[dropped_at..]
            .iter()
            .all(|event| !event.starts_with("start")),
        "no send starts after the dropped one: {events:?}"
    );
}
