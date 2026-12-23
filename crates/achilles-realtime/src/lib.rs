//! The WebSocket gateway core (W1-6): socket tickets, the `RealtimeBus`, screen-scoped presence and
//! the socket state machine. No axum and no HTTP here: `achilles-server` adapts an upgraded socket to
//! [`socket::Transport`] and supplies the session check and the presence visibility.

use std::future::Future;
use std::pin::Pin;

pub mod bus;
pub mod clock;
pub mod gateway;
pub mod linger;
pub mod presence;
pub mod protocol;
pub mod registry;
pub mod socket;
pub mod ticket;

/// Boxed `Send` future returned by async gateway traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
