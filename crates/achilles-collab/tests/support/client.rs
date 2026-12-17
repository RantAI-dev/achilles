//! The test side of one document socket. It writes frames into the socket's transport and reads
//! what the socket sends. Reads wait on the paused test clock, so a missing frame fails after
//! `WAIT` of simulated time instead of hanging. Written before the build; do not edit to make a
//! test pass.

use std::panic::resume_unwind;
use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::protocol::{
    ClientFrame, ServerFrame, decode_server_frame, encode_client_frame,
};
use achilles_collab::transport::{DocInbound, DocOutbound};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use super::harness::GENERATION;

/// How long a read waits for a frame that must arrive.
pub const WAIT: Duration = Duration::from_secs(30);

/// One read from the socket.
#[derive(Debug)]
pub enum Next {
    /// A message the socket sent.
    Message(DocOutbound),
    /// Nothing came within the window.
    Silent,
    /// The socket ended and its last message was read.
    Gone,
}

/// The `SYNC` frame, unpacked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Synced {
    pub generation: i64,
    pub role: DocRole,
    pub state_vector: Vec<u8>,
    pub diff: Vec<u8>,
}

/// One client of one document socket.
pub struct Client {
    inbound: Option<mpsc::UnboundedSender<DocInbound>>,
    outbound: mpsc::UnboundedReceiver<DocOutbound>,
    gate: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl Client {
    /// Wraps the test's ends of a socket and the task that runs it.
    pub fn new(
        inbound: mpsc::UnboundedSender<DocInbound>,
        outbound: mpsc::UnboundedReceiver<DocOutbound>,
        gate: watch::Sender<bool>,
        task: JoinHandle<()>,
    ) -> Self {
        Self {
            inbound: Some(inbound),
            outbound,
            gate,
            task: Some(task),
        }
    }

    /// Sends the auth frame, the only text frame a client sends.
    pub fn auth(&self, ticket: &str) {
        self.send_text(&json!({ "type": "auth", "ticket": ticket }).to_string());
    }

    /// Sends a text message.
    pub fn send_text(&self, text: &str) {
        self.push(DocInbound::Text(text.to_owned()));
    }

    /// Sends a binary HELLO with the client's state vector.
    pub fn hello(&self, generation: i64, state_vector: Vec<u8>) {
        self.send(ClientFrame::Hello {
            generation,
            state_vector,
        });
    }

    /// Sends an UPDATE frame.
    pub fn update(&self, generation: i64, update: Vec<u8>) {
        self.send(ClientFrame::Update { generation, update });
    }

    /// Sends an awareness state.
    pub fn awareness(&self, state: &Value) {
        self.send(ClientFrame::Awareness {
            json: state.to_string().into_bytes(),
        });
    }

    /// Sends an empty awareness payload, which clears the client's state.
    pub fn clear_awareness(&self) {
        self.send(ClientFrame::Awareness { json: Vec::new() });
    }

    /// Sends one binary message exactly as given.
    pub fn send_bytes(&self, bytes: Vec<u8>) {
        self.push(DocInbound::Binary(bytes));
    }

    /// Sends one frame.
    pub fn send(&self, frame: ClientFrame) {
        self.send_bytes(encode_client_frame(&frame));
    }

    /// Closes the client's side. The socket reads end of stream and leaves its room.
    pub fn hang_up(&mut self) {
        self.inbound = None;
    }

    /// Aborts the socket's task outright, as a cancelled or panicking socket task would end.
    pub fn abort_task(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }

    /// Makes the socket's writes wait: a peer that never reads.
    pub fn stall(&self) {
        self.gate.send_replace(false);
    }

    /// Lets the socket's writes through again.
    pub fn resume(&self) {
        self.gate.send_replace(true);
    }

    /// Sends a pong, as a peer's transport answers a ping.
    pub fn pong(&self) {
        self.push(DocInbound::Pong);
    }

    /// Sends a ping.
    pub fn ping(&self) {
        self.push(DocInbound::Ping);
    }

    /// The next message the socket sends, waiting at most `within`. A server ping is answered
    /// with a pong and skipped, as a browser transport does: only binary frames, closes and
    /// silence surface here. Use `next_raw` to observe the pings themselves.
    pub async fn next(&mut self, within: Duration) -> Next {
        let deadline = tokio::time::Instant::now() + within;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Next::Silent;
            }
            match self.next_raw(remaining).await {
                Next::Message(DocOutbound::Ping) => self.pong(),
                other => return other,
            }
        }
    }

    /// The next message exactly as sent, pings included, waiting at most `within`.
    pub async fn next_raw(&mut self, within: Duration) -> Next {
        match tokio::time::timeout(within, self.outbound.recv()).await {
            Ok(Some(message)) => Next::Message(message),
            Ok(None) => {
                self.surface_panic().await;
                Next::Gone
            }
            Err(_) => Next::Silent,
        }
    }

    /// The next binary frame, decoded. Any other message fails the test.
    pub async fn frame(&mut self) -> ServerFrame {
        match self.next(WAIT).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                decode_server_frame(&bytes).expect("the socket sent a valid server frame")
            }
            other => panic!("expected a binary frame, got {other:?}"),
        }
    }

    /// Reads until the socket closes. The close must carry `code`; for a 44xx code the message right
    /// before the close must be an `ERROR` frame. Returns that frame's code when there was one.
    pub async fn expect_close(&mut self, code: u16) -> Option<String> {
        let mut before: Option<ServerFrame> = None;
        let mut seen = Vec::new();
        loop {
            match self.next(WAIT).await {
                Next::Message(DocOutbound::Binary(bytes)) => {
                    let frame = decode_server_frame(&bytes).expect("a valid server frame");
                    seen.push(frame.clone());
                    before = Some(frame);
                }
                Next::Message(DocOutbound::Close {
                    code: got, reason, ..
                }) => {
                    assert_eq!(got, code, "close code (reason {reason:?})");
                    if (4400..4500).contains(&code) {
                        match before {
                            Some(ServerFrame::Error { code }) => return Some(code),
                            other => panic!(
                                "a 44xx close must follow an ERROR frame, the frame before was {other:?}"
                            ),
                        }
                    }
                    return None;
                }
                Next::Message(DocOutbound::Ping | DocOutbound::Text(_)) => {}
                Next::Silent => panic!("no close {code} within {WAIT:?}; frames read: {seen:?}"),
                Next::Gone => panic!("the socket ended without its close {code}"),
            }
        }
    }

    /// Fails if the socket sends anything within `within`.
    pub async fn expect_quiet(&mut self, within: Duration) {
        match self.next(within).await {
            Next::Silent => {}
            other => panic!("expected no message within {within:?}, got {other:?}"),
        }
    }

    /// The next frame, which must be `SYNC`.
    pub async fn expect_sync(&mut self) -> Synced {
        match self.frame().await {
            ServerFrame::Sync {
                generation,
                role,
                state_vector,
                diff,
            } => {
                assert_eq!(generation, GENERATION, "SYNC generation");
                Synced {
                    generation,
                    role,
                    state_vector,
                    diff,
                }
            }
            other => panic!("expected SYNC, got {other:?}"),
        }
    }

    /// The next frame, which must be `UPDATE`. Returns the update bytes.
    pub async fn expect_update(&mut self) -> Vec<u8> {
        match self.frame().await {
            ServerFrame::Update { generation, update } => {
                assert_eq!(generation, GENERATION, "UPDATE generation");
                update
            }
            other => panic!("expected UPDATE, got {other:?}"),
        }
    }

    /// The next frame, which must be `ACK`. Returns the sequence number it carries.
    pub async fn expect_ack(&mut self) -> i64 {
        match self.frame().await {
            ServerFrame::Ack { generation, seq } => {
                assert_eq!(generation, GENERATION, "ACK generation");
                seq
            }
            other => panic!("expected ACK, got {other:?}"),
        }
    }

    /// The next frame, which must be `AWARENESS`. Returns its JSON object.
    pub async fn expect_awareness(&mut self) -> Value {
        match self.frame().await {
            ServerFrame::Awareness { json } => {
                serde_json::from_slice(&json).expect("awareness carries JSON")
            }
            other => panic!("expected AWARENESS, got {other:?}"),
        }
    }

    /// The next frame, which must be `ERROR`. Returns its code.
    pub async fn expect_error(&mut self) -> String {
        match self.frame().await {
            ServerFrame::Error { code } => code,
            other => panic!("expected ERROR, got {other:?}"),
        }
    }

    /// A frame sent after the socket closed is dropped, as a peer's frame in flight would be.
    fn push(&self, message: DocInbound) {
        if let Some(inbound) = &self.inbound {
            let _ = inbound.send(message);
        }
    }

    /// Awaits the socket's task once it has ended, so a panic inside it reaches the test as the
    /// panic it was, not as a silent close.
    async fn surface_panic(&mut self) {
        if let Some(task) = self.task.take()
            && let Err(error) = task.await
            && error.is_panic()
        {
            resume_unwind(error.into_panic());
        }
    }
}
