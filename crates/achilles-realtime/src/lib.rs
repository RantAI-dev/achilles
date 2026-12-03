//! The WebSocket gateway core (W1-6): socket tickets, the `RealtimeBus`, screen-scoped presence and
//! the socket state machine. No axum and no HTTP here: `achilles-server` adapts an upgraded socket to
//! [`socket::Transport`] and supplies the session check and the presence visibility.

pub mod protocol;
