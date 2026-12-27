//! One joined client: its WebSocket on one side, its session with the engine on the other.
//!
//! One task reads and writes. While it writes to a slow client it reads nothing, neither from
//! the client nor from the engine, so what waits stays within the limits of both.
//!
//! The engine hears that the connection is gone when the [`Session`] is dropped. That happens
//! once, however this ends.

use std::sync::Arc;
use std::time::Duration;

use achilles_media_token::Key;
use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use crabkit_proto as pb;
use crabkit_proto::Message as _;
use tokio::sync::watch;
use tokio::time::{Instant, MissedTickBehavior};

use super::Shell;
use super::connection::Peer;
use super::fresh::{self, Hearing};
use super::message::{self, Unacceptable};
use super::pace::Pace;
use crate::{HostError, Session, SignalEnd};

/// The browser sets up the handlers for the answer to its offer only after it has seen that it
/// joined. When the offer came with the join, both messages are ready at the same moment.
const AFTER_JOIN: Duration = Duration::from_millis(10);

/// How often a ping goes out on the WebSocket, as in LiveKit. A connection that takes no ping any
/// more is given up like one that takes no message.
///
/// A missing pong ends nothing: the client watches its signalling itself and comes back when it
/// hears nothing, and its media goes on meanwhile.
pub(super) const PING_INTERVAL: Duration = Duration::from_secs(10);

/// A WebSocket close reason has at most 123 bytes. All of ours are fixed and shorter.
struct End {
    code: u16,
    reason: &'static str,
}

impl End {
    const fn new(code: u16, reason: &'static str) -> Self {
        Self { code, reason }
    }
}

/// How the conversation ended.
enum Over {
    /// The client closed the WebSocket.
    Closed,
    /// The connection is broken, or takes nothing any more. There is nobody to tell.
    Gone,
    /// The server closes, and says why.
    Because(End),
}

impl From<End> for Over {
    fn from(end: End) -> Self {
        Self::Because(end)
    }
}

/// Everything one conversation needs.
pub(crate) struct Talk {
    pub(crate) shell: Arc<Shell>,
    pub(crate) peer: Peer,
    pub(crate) session: Session,
    pub(crate) hearing: Hearing,
    pub(crate) key: Key,
    /// The start of the token this connection joined with.
    pub(crate) let_in: i64,
    /// The protocol version of the client.
    pub(crate) protocol: i32,
    pub(crate) offer_with_join: bool,
}

impl Talk {
    pub(crate) async fn run(mut self, mut socket: WebSocket) {
        let sid = self.session.participant_sid.clone();
        let over = match self.talk(&mut socket).await {
            Ok(never) => match never {},
            Err(over) => over,
        };
        match over {
            Over::Closed => {
                tracing::info!(participant = %sid, "signalling connection closed by the client");
                // Reading on is what sends the answer to a close. It then ends at once.
                let _ = socket.recv().await;
            }
            Over::Gone => {
                tracing::info!(participant = %sid, "signalling connection lost");
            }
            Over::Because(end) => {
                tracing::info!(
                    participant = %sid,
                    code = end.code,
                    reason = end.reason,
                    "signalling connection closed"
                );
                close(&mut socket, &self.peer, end.code, end.reason).await;
            }
        }
    }

    async fn talk(&mut self, socket: &mut WebSocket) -> Result<std::convert::Infallible, Over> {
        // The client drops anything that comes before the answer to its join.
        let Some(first) = self.session.signals.recv().await else {
            return Err(self.ended().into());
        };
        send(socket, first).await?;
        self.peer.joined();
        if self.offer_with_join {
            tokio::time::sleep(AFTER_JOIN).await;
        }

        let mut pace = Pace::new(&self.shell.config.limits);
        let mut stopping = self.shell.stopping.subscribe();
        // The first one goes out now: the token of the join may have seconds left.
        let refresh = tokio::time::sleep(Duration::ZERO);
        tokio::pin!(refresh);
        let every = self.shell.config.ping_interval;
        let mut pings = tokio::time::interval_at(Instant::now() + every, every);
        // One is enough after a write that took long.
        pings.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                received = socket.recv() => self.received(received, &mut pace).await?,
                signal = self.session.signals.recv() => match signal {
                    Some(signal) => send(socket, signal).await?,
                    None => return Err(self.ended().into()),
                },
                () = &mut refresh => {
                    let next = self.send_fresh_token(socket).await?;
                    refresh.as_mut().reset(Instant::now() + next);
                }
                () = self.hearing.change() => {
                    refresh.as_mut().reset(Instant::now());
                }
                _ = pings.tick() => ping(socket).await?,
                () = stopped(&mut stopping) => {
                    send(socket, self.going_away()).await?;
                    return Err(End::new(close_code::AWAY, "the server is going away").into());
                }
            }
        }
    }

    /// Handles what came from the client. An error ends the conversation.
    async fn received(
        &self,
        received: Option<Result<Message, axum::Error>>,
        pace: &mut Pace,
    ) -> Result<(), Over> {
        let message = match received {
            None => return Err(Over::Gone),
            Some(Ok(Message::Close(_))) => return Err(Over::Closed),
            // The limit on a frame is checked below us, and its error has no kind we could ask
            // for. For a connection that broke, nobody reads the reason.
            Some(Err(_)) => {
                let reason = "message too large or malformed";
                return Err(End::new(close_code::SIZE, reason).into());
            }
            Some(Ok(message)) => message,
        };
        let size = match &message {
            Message::Binary(bytes) | Message::Ping(bytes) | Message::Pong(bytes) => bytes.len(),
            Message::Text(text) => text.len(),
            Message::Close(_) => 0,
        };
        if !pace.takes(size) {
            return Err(End::new(close_code::POLICY, "too many messages").into());
        }
        match message {
            Message::Binary(frame) => self.pass_on(&frame).await,
            Message::Text(_) => {
                let reason = "only binary messages are supported";
                Err(End::new(close_code::UNSUPPORTED, reason).into())
            }
            // The WebSocket layer answers a ping by itself.
            Message::Ping(_) | Message::Pong(_) | Message::Close(_) => Ok(()),
        }
    }

    async fn pass_on(&self, frame: &[u8]) -> Result<(), Over> {
        let config = &self.shell.config;
        let request = match message::read(frame, &config.limits, config.simulate) {
            Ok(Some(request)) => request,
            Ok(None) => return Ok(()),
            Err(why) => {
                let code = match why {
                    Unacceptable::Malformed => close_code::PROTOCOL,
                    _ => close_code::SIZE,
                };
                return Err(End::new(code, why.reason()).into());
            }
        };
        match self.shell.engine.signal(self.session.id, request).await {
            Ok(()) => Ok(()),
            // The last messages of the engine say why, and they are still to come.
            Err(HostError::SessionEnded) => Ok(()),
            Err(HostError::Busy) => {
                // The message is lost, and the client and the engine no longer agree. When the
                // client comes back it tells the engine what it has.
                Err(End::new(close_code::AGAIN, "the server is busy").into())
            }
            Err(_) => Err(End::new(close_code::AWAY, "the server is going away").into()),
        }
    }

    /// Sends a fresh token and says when the next one is due.
    async fn send_fresh_token(&self, socket: &mut WebSocket) -> Result<Duration, Over> {
        let config = &self.shell.config;
        let current = match self.shell.engine.current(self.session.id).await {
            Ok(current) => current,
            Err(HostError::Busy) => return Ok(fresh::RETRY),
            // The end of the session is on its way.
            Err(_) => return Ok(config.fresh_interval),
        };
        let now = (config.clock)();
        let longest = self.shell.engine.decisions_kept();
        // Its start is not now: see there.
        let validity = fresh::validity(self.let_in, now, config.fresh_lifetime, longest);
        match fresh::token(current, &self.key, validity) {
            Ok(token) => send(socket, fresh::message(token).into()).await?,
            Err(error) => {
                let sid = &self.session.participant_sid;
                tracing::warn!(participant = %sid, %error, "no fresh token");
            }
        }
        Ok(config.fresh_interval)
    }

    /// Tells the client to come back with a new connection. Its fresh token is good for that.
    fn going_away(&self) -> Bytes {
        let leave = crabkit_rtc::leave_request(
            self.protocol,
            pb::DisconnectReason::ServerShutdown,
            pb::leave_request::Action::Reconnect,
        );
        leave_message(leave)
    }

    /// Why the engine ended the session. Its last message, if there was one, has been sent.
    fn ended(&self) -> End {
        match self.session.signals.end() {
            SignalEnd::Closed => End::new(close_code::NORMAL, "the session has ended"),
            SignalEnd::TooSlow => End::new(close_code::POLICY, "messages were not read in time"),
            SignalEnd::Stopped => End::new(close_code::AWAY, "the server is going away"),
        }
    }
}

/// Ends when the server is asked to stop, also when that was before.
async fn stopped(stopping: &mut watch::Receiver<bool>) {
    // The sender lives in the shell, which this conversation holds.
    let _ = stopping.wait_for(|stopping| *stopping).await;
}

async fn send(socket: &mut WebSocket, message: Bytes) -> Result<(), Over> {
    let sent = socket.send(Message::Binary(message)).await;
    sent.map_err(|_| Over::Gone)
}

async fn ping(socket: &mut WebSocket) -> Result<(), Over> {
    let sent = socket.send(Message::Ping(Bytes::new())).await;
    sent.map_err(|_| Over::Gone)
}

pub(crate) fn leave_message(leave: pb::LeaveRequest) -> Bytes {
    let message = Some(pb::signal_response::Message::Leave(leave));
    pb::SignalResponse { message }.encode_to_vec().into()
}

/// Says why the server closes, and lets the client read it.
pub(crate) async fn close(socket: &mut WebSocket, peer: &Peer, code: u16, reason: &'static str) {
    peer.explained();
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = socket.send(Message::Close(Some(frame))).await;
}
