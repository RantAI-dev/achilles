//! Adapter from axum's `WebSocket` to `achilles_realtime::socket::Transport`.

use achilles_realtime::BoxFuture;
use achilles_realtime::socket::{Inbound, Outbound, Transport, TransportClosed};
use axum::extract::ws::{CloseFrame, Message, WebSocket};

pub(crate) struct AxumTransport {
    socket: WebSocket,
}

impl AxumTransport {
    pub(crate) fn new(socket: WebSocket) -> Self {
        Self { socket }
    }
}

impl Transport for AxumTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>> {
        Box::pin(async move {
            match self.socket.recv().await {
                Some(Ok(Message::Text(text))) => Some(Inbound::Text(text.to_string())),
                Some(Ok(Message::Binary(_))) => Some(Inbound::Binary),
                Some(Ok(Message::Ping(_))) => Some(Inbound::Ping),
                Some(Ok(Message::Pong(_))) => Some(Inbound::Pong),
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => None,
            }
        })
    }

    fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move {
            let msg = match frame {
                Outbound::Text(text) => Message::Text(text.into()),
                Outbound::Ping => Message::Ping(Default::default()),
                Outbound::Close { code, reason } => Message::Close(Some(CloseFrame {
                    code,
                    reason: reason.into(),
                })),
            };
            self.socket.send(msg).await.map_err(|_| TransportClosed)
        })
    }
}
