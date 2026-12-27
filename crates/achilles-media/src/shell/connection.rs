//! The TCP connections of the clients, with the limits that are measured in time.
//!
//! axum reads requests without a time limit, and a WebSocket has none either. So the limits are
//! here, below both: a connection that has not joined in time cannot be read any more, and a
//! write that makes no progress for too long fails. Either ends whatever waits for it. The same
//! happens to a connection whose place has gone to a newer one ([`super::doors`]).

use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::extract::connect_info::Connected;
use axum::serve::{IncomingStream, Listener};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{Instant, Sleep};

use super::doors::{Doors, Place};
use super::limits::ShellLimits;

/// After an error of the listener itself, such as too many open files. The system needs a moment.
const ACCEPT_PAUSE: Duration = Duration::from_millis(200);

/// Accepts connections as long as there is a place for them, or one that can be had.
pub(crate) struct Door {
    listener: TcpListener,
    doors: Arc<Doors>,
    times: Times,
    refused: Arc<AtomicU64>,
}

#[derive(Clone, Copy)]
struct Times {
    accept_to_join: Duration,
    write_stall: Duration,
    linger: Duration,
    linger_bytes: usize,
}

impl Door {
    pub(crate) fn new(listener: TcpListener, doors: Arc<Doors>, limits: &ShellLimits) -> Self {
        Self {
            listener,
            doors,
            times: Times {
                accept_to_join: limits.accept_to_join,
                write_stall: limits.write_stall,
                linger: limits.linger,
                linger_bytes: limits.linger_bytes,
            },
            refused: Arc::default(),
        }
    }

    /// Connections closed right after they were accepted, for want of a place.
    pub(crate) fn refused(&self) -> Arc<AtomicU64> {
        self.refused.clone()
    }
}

impl Listener for Door {
    type Io = Connection;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Connection, SocketAddr) {
        loop {
            let (stream, peer) = match self.listener.accept().await {
                Ok(accepted) => accepted,
                // The client was gone before we got to it.
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionAborted | io::ErrorKind::ConnectionReset
                    ) =>
                {
                    continue;
                }
                Err(error) => {
                    tracing::error!(%error, "cannot accept a signalling connection");
                    tokio::time::sleep(ACCEPT_PAUSE).await;
                    continue;
                }
            };
            let Ok(place) = self.doors.enter(peer.ip()) else {
                self.refused.fetch_add(1, Ordering::Relaxed);
                continue;
            };
            // Signal messages are small and somebody waits for each of them.
            let _ = stream.set_nodelay(true);
            return (Connection::new(stream, place, self.times), peer);
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.listener.local_addr()
    }
}

/// What a request handler knows about the connection its request came on.
#[derive(Clone)]
pub(crate) struct Peer(Arc<Shared>);

struct Shared {
    place: Place,
    joined: AtomicBool,
    explained: AtomicBool,
}

impl Peer {
    pub(crate) fn place(&self) -> &Place {
        &self.0.place
    }

    /// The client has joined: the time limit for that no longer counts.
    pub(crate) fn joined(&self) {
        self.0.joined.store(true, Ordering::Release);
    }

    /// The server has said why it closes, and the client should get to read it.
    pub(crate) fn explained(&self) {
        self.0.explained.store(true, Ordering::Release);
    }
}

impl Connected<IncomingStream<'_, Door>> for Peer {
    fn connect_info(stream: IncomingStream<'_, Door>) -> Self {
        Self(stream.io().shared.clone())
    }
}

/// One TCP connection. It holds its place until it is dropped, and with it the last [`Peer`].
pub(crate) struct Connection {
    /// `None` only while it is being dropped.
    stream: Option<TcpStream>,
    shared: Arc<Shared>,
    times: Times,
    to_join: Pin<Box<Sleep>>,
    /// Runs while a write waits for the client.
    stall: Option<Pin<Box<Sleep>>>,
    /// Ends when the place goes to somebody else. `None` after that.
    displaced: Option<Pin<Box<dyn Future<Output = ()> + Send>>>,
}

impl Connection {
    fn new(stream: TcpStream, place: Place, times: Times) -> Self {
        Self {
            displaced: Some(Box::pin(place.displaced())),
            stream: Some(stream),
            shared: Arc::new(Shared {
                place,
                joined: AtomicBool::new(false),
                explained: AtomicBool::new(false),
            }),
            times,
            to_join: Box::pin(tokio::time::sleep(times.accept_to_join)),
            stall: None,
        }
    }

    fn stream(&mut self) -> io::Result<Pin<&mut TcpStream>> {
        let stream = self.stream.as_mut().map(Pin::new);
        stream.ok_or_else(|| io::ErrorKind::NotConnected.into())
    }

    /// An error once the place has gone to somebody else. Until then whoever waits for this
    /// connection is woken when that happens.
    fn has_place(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if let Some(displaced) = &mut self.displaced
            && displaced.as_mut().poll(cx).is_pending()
        {
            return Ok(());
        }
        self.displaced = None;
        Err(io::ErrorKind::ConnectionAborted.into())
    }

    /// Passes the result of a write on, and turns waiting for too long into an error.
    fn watched<T>(
        &mut self,
        cx: &mut Context<'_>,
        written: Poll<io::Result<T>>,
    ) -> Poll<io::Result<T>> {
        if written.is_ready() {
            self.stall = None;
            return written;
        }
        let limit = self.times.write_stall;
        let stall = self
            .stall
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(limit)));
        match stall.as_mut().poll(cx) {
            Poll::Ready(()) => Poll::Ready(Err(io::ErrorKind::TimedOut.into())),
            Poll::Pending => Poll::Pending,
        }
    }
}

impl AsyncRead for Connection {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.has_place(cx)?;
        if !self.shared.joined.load(Ordering::Acquire) && self.to_join.as_mut().poll(cx).is_ready()
        {
            return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
        }
        self.stream()?.poll_read(cx, buf)
    }
}

impl AsyncWrite for Connection {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.has_place(cx)?;
        let written = self.stream()?.poll_write(cx, buf);
        self.watched(cx, written)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.has_place(cx)?;
        let written = self.stream()?.poll_write_vectored(cx, bufs);
        self.watched(cx, written)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream
            .as_ref()
            .is_some_and(AsyncWrite::is_write_vectored)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        // While a request waits for the engine this is all that hyper may ask of the connection.
        self.has_place(cx)?;
        let flushed = self.stream()?.poll_flush(cx);
        self.watched(cx, flushed)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.has_place(cx)?;
        self.stream()?.poll_shutdown(cx)
    }
}

/// A socket that is closed with unread bytes resets the connection, and the client then loses
/// the reason it was just sent. So a connection with a reason ends its own half first, and reads
/// and forgets what the client still sends, for a short time and a bounded number of bytes, or
/// until somebody else needs the place. Nobody is joined with it any more, so that is allowed.
impl Drop for Connection {
    fn drop(&mut self) {
        if !self.shared.explained.load(Ordering::Acquire) {
            return;
        }
        let (Some(stream), Ok(runtime)) =
            (self.stream.take(), tokio::runtime::Handle::try_current())
        else {
            return;
        };
        self.shared.place.over();
        let (shared, times) = (self.shared.clone(), self.times);
        runtime.spawn(async move {
            let until = Instant::now() + times.linger;
            let displaced = shared.place.displaced();
            tokio::select! {
                () = displaced => {}
                _ = tokio::time::timeout_at(until, forget(stream, times.linger_bytes)) => {}
            }
            // The place counts until here.
            drop(shared);
        });
    }
}

async fn forget(mut stream: TcpStream, mut bytes: usize) {
    if stream.shutdown().await.is_err() {
        return;
    }
    let mut unread = [0; 4096];
    while let Ok(read) = stream.read(&mut unread).await {
        if read == 0 || read > bytes {
            return;
        }
        bytes -= read;
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use std::net::IpAddr;

    use super::*;

    const PATIENCE: Duration = Duration::from_secs(20);

    /// A server with one place in all, the connection that has it, and its client.
    async fn one_place(limits: ShellLimits) -> (Arc<Doors>, Connection, TcpStream) {
        let limits = ShellLimits {
            connections: 1,
            spare_connections: 0,
            ..limits
        };
        let doors = Doors::new(&limits, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut door = Door::new(listener, doors.clone(), &limits);
        let (client, (connection, _)) = tokio::join!(TcpStream::connect(address), door.accept());
        (doors, connection, client.unwrap())
    }

    fn somebody_else() -> IpAddr {
        IpAddr::from([192, 0, 2, 1])
    }

    /// The other limits are far away, so only the lost place can be the reason.
    #[tokio::test]
    async fn a_connection_that_lost_its_place_ends_whatever_it_waits_for() {
        for writes in [false, true] {
            let limits = ShellLimits {
                accept_to_join: PATIENCE * 10,
                write_stall: PATIENCE * 10,
                ..Default::default()
            };
            let (doors, mut connection, _client) = one_place(limits).await;
            let waiting = tokio::spawn(async move {
                if writes {
                    // More than the system takes from a server whose client does not read.
                    connection.write_all(&vec![0; 64 << 20]).await
                } else {
                    connection.read_u8().await.map(|_| ())
                }
            });
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(!waiting.is_finished());
            let _place = doors.enter(somebody_else()).unwrap();
            let ended = tokio::time::timeout(PATIENCE, waiting).await;
            let error = ended.expect("it ends").unwrap().unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::ConnectionAborted);
        }
    }

    #[tokio::test]
    async fn a_connection_that_is_ending_makes_way_whoever_had_it() {
        for joined in [false, true] {
            is_ending_and_makes_way(joined).await;
        }
    }

    async fn is_ending_and_makes_way(joined: bool) {
        let limits = ShellLimits {
            linger: PATIENCE * 10,
            ..Default::default()
        };
        let (doors, connection, _client) = one_place(limits).await;
        let shared = Arc::downgrade(&connection.shared);
        let peer = Peer(connection.shared.clone());
        if joined {
            assert_eq!(peer.place().join(), Ok(()));
        } else {
            assert!(peer.place().keep(), "as a call of the server API");
        }
        peer.explained();
        drop(peer);
        drop(connection);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(shared.upgrade().is_some(), "it still waits for the client");
        assert_eq!(doors.open(), 1);
        let _place = doors.enter(somebody_else()).unwrap();
        let ended = async {
            while shared.upgrade().is_some() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        let ended = tokio::time::timeout(PATIENCE, ended).await;
        ended.expect("nothing is left of it");
        assert_eq!(doors.open(), 1);
    }
}
