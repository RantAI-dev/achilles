//! Reads a closed WebSocket on until the client's own close, within limits. The gateway socket and
//! the document socket share it.

use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};

/// How long a closed socket waits for the client's own close.
pub(crate) const LINGER_TIMEOUT: Duration = Duration::from_secs(5);

/// How much a closed socket reads and throws away before it stops waiting.
pub(crate) const LINGER_MAX_BYTES: usize = 8 * 1024 * 1024;

/// The least one message takes from that budget: empty frames would otherwise be read without bound.
pub(crate) const LINGER_MIN_CHARGE: usize = 1024;

/// RFC 6455 section 7.1.1: after its close the server reads on and throws away what arrives, until
/// the client's own close. Dropping the connection with unread bytes makes TCP reset it, and a
/// client that was still sending then sees 1006 instead of the code.
pub(crate) async fn read_until_close(socket: &mut WebSocket) {
    let discard = async {
        let mut left = LINGER_MAX_BYTES;
        while let Some(Ok(message)) = socket.recv().await {
            if matches!(message, Message::Close(_)) {
                return;
            }
            let charge = message.into_data().len().max(LINGER_MIN_CHARGE);
            let Some(rest) = left.checked_sub(charge) else {
                return;
            };
            left = rest;
        }
    };
    let _ = tokio::time::timeout(LINGER_TIMEOUT, discard).await;
}
