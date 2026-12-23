//! Adapter from axum's `WebSocket` to `achilles_collab::DocTransport`. Unlike the gateway
//! transport, binary payloads are carried: a document frame is binary.

use std::time::Duration;

use achilles_collab::transport::{
    BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed,
};
use axum::extract::ws::{CloseFrame, Message, WebSocket};

/// How long a closed socket waits for the client's own close.
pub(super) const LINGER_TIMEOUT: Duration = Duration::from_secs(5);

/// How much a closed socket reads and throws away before it stops waiting.
pub(super) const LINGER_MAX_BYTES: usize = 8 * 1024 * 1024;

/// One inbound axum message as the document socket reads it. `None` once the peer has gone:
/// a close frame, a transport error, or the end of the stream.
fn inbound(message: Message) -> Option<DocInbound> {
    match message {
        Message::Text(text) => Some(DocInbound::Text(text.to_string())),
        Message::Binary(bytes) => Some(DocInbound::Binary(bytes.to_vec())),
        Message::Ping(_) => Some(DocInbound::Ping),
        Message::Pong(_) => Some(DocInbound::Pong),
        Message::Close(_) => None,
    }
}

/// One outbound socket frame as axum sends it. A close carries its code and reason through,
/// unchanged.
fn outbound(frame: DocOutbound) -> Message {
    match frame {
        DocOutbound::Text(text) => Message::Text(text.into()),
        // The Arc is the shared frame every member's queue holds: taking it as the
        // Bytes owner sends that same allocation, with no per-member copy.
        DocOutbound::Binary(bytes) => Message::Binary(bytes::Bytes::from_owner(bytes)),
        DocOutbound::Ping => Message::Ping(bytes::Bytes::new()),
        DocOutbound::Close { code, reason } => Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })),
    }
}

pub(crate) struct AxumDocTransport {
    socket: WebSocket,
    has_sent_close: bool,
}

impl AxumDocTransport {
    pub(crate) fn new(socket: WebSocket) -> Self {
        Self {
            socket,
            has_sent_close: false,
        }
    }
}

impl DocTransport for AxumDocTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move {
            match self.socket.recv().await {
                Some(Ok(message)) => inbound(message),
                Some(Err(_)) | None => None,
            }
        })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move {
            let is_close = matches!(frame, DocOutbound::Close { .. });
            self.socket
                .send(outbound(frame))
                .await
                .map_err(|_| TransportClosed)?;
            self.has_sent_close = is_close;
            Ok(())
        })
    }

    /// RFC 6455 section 7.1.1: after its close the server reads on and throws away what arrives, until
    /// the client's own close. Dropping the connection with unread bytes makes TCP reset it, and a
    /// client that was still sending then sees 1006 instead of the code.
    fn linger(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            if !self.has_sent_close {
                return;
            }
            let discard = async {
                let mut left = LINGER_MAX_BYTES;
                while let Some(Ok(message)) = self.socket.recv().await {
                    if matches!(message, Message::Close(_)) {
                        return;
                    }
                    let Some(rest) = left.checked_sub(message.into_data().len()) else {
                        return;
                    };
                    left = rest;
                }
            };
            let _ = tokio::time::timeout(LINGER_TIMEOUT, discard).await;
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::sync::Arc;

    use super::*;

    #[test]
    fn inbound_maps_binary_text_ping_pong_and_close() {
        assert_eq!(
            inbound(Message::Binary(bytes::Bytes::from_static(&[1, 2, 3]))),
            Some(DocInbound::Binary(vec![1, 2, 3]))
        );
        assert_eq!(
            inbound(Message::Text("auth".into())),
            Some(DocInbound::Text("auth".to_owned()))
        );
        assert_eq!(
            inbound(Message::Ping(Default::default())),
            Some(DocInbound::Ping)
        );
        assert_eq!(
            inbound(Message::Pong(Default::default())),
            Some(DocInbound::Pong)
        );
        assert_eq!(inbound(Message::Close(None)), None);
        assert_eq!(
            inbound(Message::Close(Some(CloseFrame {
                code: 1000,
                reason: "done".into(),
            }))),
            None
        );
    }

    #[test]
    fn outbound_binary_keeps_the_shared_buffer_without_copying() {
        let binary: Arc<[u8]> = Arc::from(vec![9_u8, 8, 7].as_slice());
        let ptr = binary.as_ptr();
        match outbound(DocOutbound::Binary(binary)) {
            Message::Binary(bytes) => {
                assert_eq!(bytes.as_ptr(), ptr, "the frame buffer is sent as-is");
                assert_eq!(&bytes[..], &[9, 8, 7]);
            }
            other => panic!("expected binary, got {other:?}"),
        }
    }

    #[test]
    fn outbound_maps_binary_text_ping_and_close_with_code_and_reason() {
        let binary: Arc<[u8]> = Arc::from(vec![9_u8, 8, 7].as_slice());
        match outbound(DocOutbound::Binary(binary)) {
            Message::Binary(bytes) => assert_eq!(&bytes[..], &[9, 8, 7]),
            other => panic!("expected binary, got {other:?}"),
        }
        match outbound(DocOutbound::Text("hello".to_owned())) {
            Message::Text(text) => assert_eq!(text.as_str(), "hello"),
            other => panic!("expected text, got {other:?}"),
        }
        assert!(matches!(outbound(DocOutbound::Ping), Message::Ping(_)));
        match outbound(DocOutbound::Close {
            code: 4409,
            reason: "stale generation".to_owned(),
        }) {
            Message::Close(Some(frame)) => {
                assert_eq!(frame.code, 4409);
                let reason: &str = &frame.reason;
                assert_eq!(reason, "stale generation");
            }
            other => panic!("expected close, got {other:?}"),
        }
    }
}
