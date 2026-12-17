#![allow(
    clippy::todo,
    unused_variables,
    dead_code,
    reason = "contract stubs: the bodies are todo!() until the build lands"
)]
//! The document socket loop (W4-3 PR B, plan items 9, 10, 14 and 17). It runs one socket from the
//! first frame to its close: auth, HELLO, then the frames of a joined member.

use std::sync::Arc;

use achilles_realtime::registry::{Admission, SocketRegistry};
use achilles_realtime::ticket::TicketStore;
use uuid::Uuid;

use crate::manager::RoomManager;
use crate::transport::DocTransport;

/// Runs one document socket on `transport` for `asset_id` until it closes. `admission` is the slot
/// the server's upgrade took; `origin` is the request's Origin header. Returns once the socket has
/// sent its last frame and left its room.
pub async fn run_document_socket<T: DocTransport>(
    manager: Arc<RoomManager>,
    transport: T,
    registry: Arc<SocketRegistry>,
    admission: Admission,
    tickets: Arc<TicketStore>,
    asset_id: Uuid,
    origin: String,
) {
    todo!()
}
