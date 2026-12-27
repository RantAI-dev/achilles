//! Real-time document rooms (W4-3 PR B): the Yjs binary wire codec, the room manager and the
//! document socket loop. No HTTP route and no PostgreSQL code here: the store and the permission
//! check are traits, so the room tests need no database.

mod budget;
mod checkpoint;
mod lanes;
mod outbox;
mod room;
mod rooms;
mod strikes;

pub mod access;
pub mod config;
pub mod manager;
pub mod protocol;
pub mod revocation;
pub mod socket;
pub mod store;
#[cfg(feature = "test-support")]
pub mod test_support;
pub mod transport;

pub use access::{AccessCheck, AccessError, DocRole, DocumentAccess};
pub use config::CollabConfig;
pub use lanes::HEAVY as HEAVY_UPDATE_COST;
pub use manager::{RecheckScope, RoomManager};
pub use socket::run_document_socket;
pub use store::RoomStore;
pub use transport::{BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed};
