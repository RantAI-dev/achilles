//! ICE over TCP (RFC 6544), the passive side: clients whose network drops UDP connect here.
//!
//! The listener runs on the engine thread, because a connection hands its packets to the same
//! engine as the UDP sockets and takes its outgoing frames from a queue that cannot leave that
//! thread. Framing is RFC 4571.
//!
//! The engine offers the TCP address as a passive host candidate with a lower priority than the
//! UDP one (type preference 90 against 126), so a client that can use UDP does.

mod connection;
mod frames;
mod registry;

#[cfg(test)]
mod tests;

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::rc::Rc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};

pub use connection::{FIRST_FRAME, FIRST_FRAME_MAX, IDLE, WRITE_STALL};
pub(crate) use registry::Registry;

/// How long the listener waits after `accept` failed for a reason that the next call would meet
/// again at once, such as too many open files.
pub const ACCEPT_PAUSE: Duration = Duration::from_millis(100);

/// Where connections come from. The tests put streams in memory behind it.
pub(crate) trait Accept {
    type Stream: AsyncRead + AsyncWrite + Unpin + 'static;

    fn accept(&mut self) -> impl Future<Output = io::Result<(Self::Stream, SocketAddr)>>;
}

impl Accept for tokio::net::TcpListener {
    type Stream = tokio::net::TcpStream;

    async fn accept(&mut self) -> io::Result<(Self::Stream, SocketAddr)> {
        let (stream, remote) = tokio::net::TcpListener::accept(self).await?;
        // A media packet must not wait for a second one to fill the segment.
        let _ = stream.set_nodelay(true);
        Ok((stream, remote))
    }
}

/// A listening socket for `bind`, ready for [`listen`].
pub(crate) fn bind(bind: SocketAddr) -> io::Result<std::net::TcpListener> {
    let listener = std::net::TcpListener::bind(bind)?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

/// Accepts connections for the candidate `advertised` and gives each a task, for as long as the
/// engine thread runs.
pub(crate) async fn listen<A: Accept>(
    mut acceptor: A,
    advertised: SocketAddr,
    registry: Rc<Registry>,
) {
    loop {
        let (stream, remote) = match acceptor.accept().await {
            Ok(accepted) => accepted,
            Err(error) if concerns_one_connection(&error) => {
                tokio::task::yield_now().await;
                continue;
            }
            Err(error) => {
                tracing::warn!(error = %error, "ice tcp accept failed, the listener pauses");
                tokio::time::sleep(ACCEPT_PAUSE).await;
                continue;
            }
        };
        // The engine and the limits see an IPv4 peer as IPv4, whatever family the socket has.
        let remote = SocketAddr::new(remote.ip().to_canonical(), remote.port());
        // A refused connection is closed by dropping its stream. It gets no task and no answer.
        if let Ok(connection) = registry.admit(advertised, remote) {
            tokio::task::spawn_local(connection::serve(stream, connection));
        }
    }
}

/// An error that is over with the connection it belongs to. The next `accept` has no reason to
/// fail, so nothing waits.
fn concerns_one_connection(error: &io::Error) -> bool {
    use io::ErrorKind::{ConnectionAborted, ConnectionRefused, ConnectionReset, Interrupted};
    matches!(
        error.kind(),
        ConnectionAborted | ConnectionRefused | ConnectionReset | Interrupted
    )
}
