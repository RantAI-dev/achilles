//! Real-time document rooms (W4-3 PR B): the Yjs binary wire codec, the room manager and the
//! document socket loop. This is the contract: every type and signature the acceptance tests use.
//! Bodies that carry behaviour are `todo!()` until the build lands. No HTTP route and no PostgreSQL
//! code here: the store and the permission check are traits, so the room tests need no database.

pub mod access;
pub mod config;
pub mod manager;
pub mod protocol;
pub mod socket;
pub mod store;
pub mod transport;

pub use access::{AccessCheck, AccessError, DocRole, DocumentAccess};
pub use config::CollabConfig;
pub use manager::{RecheckScope, RoomManager};
pub use socket::run_document_socket;
pub use store::RoomStore;
pub use transport::{BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed};
