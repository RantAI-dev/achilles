//! The media server: the engine on a thread of its own, and the signalling for the clients.
//!
//! [`start`] runs the engine on one thread and returns an [`EngineHandle`]. Code on any tokio
//! runtime sends commands through the handle and reads signal messages and events from bounded
//! channels. ICE over TCP is served on the engine thread ([`ice_tcp`]).
//!
//! The module [`shell`] is what clients talk to: it checks their tokens and carries their signal
//! messages over a WebSocket. Everything else here knows nothing of HTTP or tokens.
//!
//! What every bound protects:
//!
//! - **Commands** wait in one bounded queue. A caller waits a fixed time for a place and then
//!   gets [`HostError::Busy`].
//! - **Signal messages** of a participant wait in a channel bounded by count and by bytes. The
//!   engine never waits for a slow client: it closes the participant ([`SignalEnd::TooSlow`]).
//! - **Events** wait in a channel bounded the same way. The module `events` says what happens
//!   when the shell falls behind.
//! - **A panic** on the engine thread ends the process ([`PANIC_EXIT_CODE`]).

mod attributes;
mod budget;
mod command;
pub mod config;
mod decisions;
mod events;
#[cfg(test)]
mod fault;
mod handle;
mod host;
pub mod ice_tcp;
mod panic_exit;
mod session;
pub mod shell;
#[cfg(test)]
mod tests;

pub use command::{Current, HostError, HostStats, JoinCheck};
pub use config::{HostConfig, HostLimits, IceTcpConfig, Listen};
pub use events::{EventReceiver, HostEvent};
pub use handle::EngineHandle;
pub use host::{EngineThread, StartError, Started, start};
pub use panic_exit::PANIC_EXIT_CODE;
pub use session::{Session, SessionId, SignalEnd, SignalReceiver};

/// The types of the engine that calls and answers are made of.
pub use crabkit_auth as auth;
pub use crabkit_config as engine_config;
pub use crabkit_proto as proto;
pub use crabkit_rtc::{ApiError, EngineStats, JoinError, JoinParams};
