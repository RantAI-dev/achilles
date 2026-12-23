//! Adapter from axum's `WebSocket` to `achilles_realtime::socket::Transport`.

use achilles_realtime::BoxFuture;
use achilles_realtime::socket::{Inbound, Outbound, Transport, TransportClosed};
use axum::extract::ws::{CloseFrame, Message, WebSocket};

use crate::ws::linger::read_until_close;

pub(crate) struct AxumTransport {
    socket: WebSocket,
    has_sent_close: bool,
}

impl AxumTransport {
    pub(crate) fn new(socket: WebSocket) -> Self {
        Self {
            socket,
            has_sent_close: false,
        }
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
            let is_close = matches!(frame, Outbound::Close { .. });
            let msg = match frame {
                Outbound::Text(text) => Message::Text(text.into()),
                Outbound::Ping => Message::Ping(Default::default()),
                Outbound::Close { code, reason } => Message::Close(Some(CloseFrame {
                    code,
                    reason: reason.into(),
                })),
            };
            self.socket.send(msg).await.map_err(|_| TransportClosed)?;
            self.has_sent_close = is_close;
            Ok(())
        })
    }

    fn linger(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            if self.has_sent_close {
                read_until_close(&mut self.socket).await;
            }
        })
    }
}
