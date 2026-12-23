//! The byte transport of one document socket (W4-3 PR B). The gateway's `socket::Transport` drops
//! binary payloads, so the document socket has its own trait that carries them.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

/// A boxed `Send` future that borrows from `'a`. Local, so the crate needs no `futures` crate.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// One message from the peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocInbound {
    /// A text message. Only the `auth` frame is text.
    Text(String),
    /// A binary message: one protocol frame.
    Binary(Vec<u8>),
    Ping,
    Pong,
}

/// One message to the peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocOutbound {
    Text(String),
    /// A binary frame. The queues of every member it goes to share one allocation.
    Binary(Arc<[u8]>),
    Ping,
    /// The last message the socket sends: the peer is then closed with `code`.
    Close {
        code: u16,
        reason: String,
    },
}

/// The peer has gone, so the message was not sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("transport closed")]
pub struct TransportClosed;

/// The byte transport of one document socket. `recv` yields `None` once the peer has gone.
pub trait DocTransport: Send + 'static {
    /// The next message from the peer, or `None` when it has gone.
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>>;
    /// Writes one message. Fails once the peer has gone.
    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>>;
    /// Runs once, after the socket's last message and before the transport is dropped. A transport
    /// over TCP reads on here for a bounded time: a connection dropped with unread bytes is reset,
    /// and the peer then loses the close.
    fn linger(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}
