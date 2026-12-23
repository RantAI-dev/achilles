//! Transport trait and per-socket state machine (auth handshake -> ready loop -> teardown).

mod presence_watch;
mod queue;
mod rate;
mod ready;
mod writer;

use std::sync::Arc;
use std::time::Instant;

use achilles_core::error_codes::ErrorCode;
use tokio::sync::watch;

use crate::BoxFuture;
use crate::bus::Topic;
use crate::gateway::{Admission, Gateway, SessionCheckError, SocketContext};
use crate::protocol::{
    CLOSE_GOING_AWAY, CLOSE_RATE_LIMITED, CLOSE_TOO_LARGE, CLOSE_TRY_AGAIN, CLOSE_UNAUTHENTICATED,
    ClientFrame, MAX_TEXT_BYTES, ServerFrame,
};
use crate::registry::{ClaimError, SocketKind};
use crate::socket::rate::RateLimiter;
use crate::socket::ready::{ReadyInputs, run_ready};
use crate::socket::writer::{WriteStop, close_going_away, close_with_error, send_frame};

/// An inbound WebSocket frame delivered by a [`Transport`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Inbound {
    Text(String),
    Binary,
    Ping,
    Pong,
}

/// An outbound WebSocket frame sent through a [`Transport`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outbound {
    Text(String),
    Ping,
    Close { code: u16, reason: &'static str },
}

/// Returned by [`Transport::send`] when the peer or underlying socket has closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransportClosed;

/// Transport adapter implemented by the server crate (or an in-memory channel in tests).
pub trait Transport: Send + 'static {
    /// Receives the next inbound frame, or `None` when the peer closed or errored.
    fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>>;

    /// Sends one outbound frame. Implementations may be non-cancel-safe.
    fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>>;

    /// After a close it sent, reads and throws away what the peer still sends, until the peer's own
    /// close. Returns at once when it sent none, or when there is no connection to keep.
    fn linger(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

/// Counts a ready socket out of presence when dropped, so a panic or an aborted task can never leave
/// its user online.
struct ReadyPresence {
    gateway: Arc<Gateway>,
    user_id: uuid::Uuid,
}

impl Drop for ReadyPresence {
    fn drop(&mut self) {
        self.gateway.presence.socket_closed(
            self.user_id,
            self.gateway.settings.offline_grace,
            Arc::clone(&self.gateway.bus),
        );
    }
}

/// Runs one gateway socket to its close, then waits for the client's own close.
pub(crate) async fn run_socket<T: Transport>(
    gateway: Arc<Gateway>,
    mut admission: Admission,
    mut transport: T,
    ctx: SocketContext,
) {
    serve_socket(&gateway, &mut admission, &mut transport, &ctx).await;
    // The person's lease and presence are released by now. A socket refused before it was
    // authenticated still holds its waiting slot, so the limit on those covers this wait too.
    let shutdown = gateway.subscribe_shutdown();
    gateway.lingering.wait(shutdown, transport.linger()).await;
}

/// Everything up to the close frame. The lease and the presence end with it.
async fn serve_socket<T: Transport>(
    gateway: &Arc<Gateway>,
    admission: &mut Admission,
    transport: &mut T,
    ctx: &SocketContext,
) {
    let settings = &gateway.settings;
    let mut shutdown_rx = gateway.subscribe_shutdown();
    if gateway.is_shutting_down() {
        close_going_away(transport, Instant::now() + settings.close_budget).await;
        return;
    }

    let mut rate = RateLimiter::new(settings.rate_window, settings.rate_max_frames);
    let auth_deadline = Instant::now() + settings.auth_timeout;

    let Some(ticket) = recv_auth_ticket(
        transport,
        ctx,
        settings,
        auth_deadline,
        &mut rate,
        &mut shutdown_rx,
    )
    .await
    else {
        return;
    };

    let Ok(ticket_session) = gateway.tickets.redeem(&ticket, &ctx.origin) else {
        close_with_error(
            transport,
            ErrorCode::Unauthenticated,
            CLOSE_UNAUTHENTICATED,
            &ctx.request_id,
            Instant::now() + settings.write_timeout,
        )
        .await;
        return;
    };

    let lease = match gateway
        .registry()
        .claim(admission, SocketKind::Gateway, &ticket_session)
    {
        Ok(lease) => lease,
        Err(ClaimError::LimitReached) => {
            close_with_error(
                transport,
                ErrorCode::RateLimited,
                CLOSE_RATE_LIMITED,
                &ctx.request_id,
                Instant::now() + settings.write_timeout,
            )
            .await;
            return;
        }
        Err(ClaimError::ShuttingDown) => {
            close_going_away(transport, Instant::now() + settings.close_budget).await;
            return;
        }
    };
    let mut disconnect_rx = lease.disconnect_rx();

    let Some(session) = verify_session_for_auth(
        gateway,
        transport,
        ctx,
        ticket_session.session_id,
        &mut shutdown_rx,
        &mut disconnect_rx,
    )
    .await
    else {
        return;
    };

    if gateway.is_shutting_down() {
        close_going_away(transport, Instant::now() + settings.close_budget).await;
        return;
    }
    if lease.update_session_and_is_disconnected(&session) {
        close_with_error(
            transport,
            ErrorCode::Unauthenticated,
            CLOSE_UNAUTHENTICATED,
            &ctx.request_id,
            Instant::now() + settings.close_budget,
        )
        .await;
        return;
    }

    let user_sub = gateway.bus.subscribe(&Topic::User {
        org_id: session.org_id,
        user_id: session.user_id,
    });
    gateway
        .presence
        .socket_ready(session.user_id, &*gateway.bus);
    let presence_guard = ReadyPresence {
        gateway: Arc::clone(gateway),
        user_id: session.user_id,
    };
    let ready_started_at = Instant::now();
    admission.release_waiting();

    let ready_text = ServerFrame::Ready {
        user_id: session.user_id,
        org_id: session.org_id,
    }
    .to_text();

    let end_reason = match send_frame(
        transport,
        Outbound::Text(ready_text),
        settings.write_timeout,
        settings.close_budget,
        &mut shutdown_rx,
        &mut disconnect_rx,
    )
    .await
    {
        Ok(()) => {
            run_ready(
                transport,
                ReadyInputs {
                    gateway,
                    ctx,
                    session: session.clone(),
                    lease: &lease,
                    user_sub,
                    rate,
                    shutdown_rx: &mut shutdown_rx,
                    disconnect_rx: &mut disconnect_rx,
                },
            )
            .await
        }
        Err(WriteStop::Shutdown(deadline)) => {
            drop(user_sub);
            close_going_away(transport, deadline).await;
            ready::SocketEndReason {
                code: "going_away",
                close_code: Some(CLOSE_GOING_AWAY),
            }
        }
        Err(WriteStop::Disconnect(deadline)) => {
            drop(user_sub);
            close_with_error(
                transport,
                ErrorCode::Unauthenticated,
                CLOSE_UNAUTHENTICATED,
                &ctx.request_id,
                deadline,
            )
            .await;
            ready::SocketEndReason {
                code: "unauthenticated",
                close_code: Some(CLOSE_UNAUTHENTICATED),
            }
        }
        Err(WriteStop::TransportClosed) => {
            drop(user_sub);
            ready::SocketEndReason {
                code: "peer_closed",
                close_code: None,
            }
        }
        Err(WriteStop::DropTransport) => {
            drop(user_sub);
            ready::SocketEndReason {
                code: "write_timeout",
                close_code: None,
            }
        }
    };

    drop(presence_guard);
    let duration_ms = u64::try_from(ready_started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
    tracing::info!(
        request_id = %ctx.request_id,
        user_id = %session.user_id,
        tenant_id = %session.org_id,
        code = end_reason.code,
        close_code = end_reason.close_code,
        duration_ms,
        "ws socket closed"
    );
    drop(lease);
}

async fn recv_auth_ticket<T: Transport>(
    transport: &mut T,
    ctx: &SocketContext,
    settings: &crate::gateway::GatewaySettings,
    auth_deadline: Instant,
    rate: &mut RateLimiter,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Option<String> {
    loop {
        let auth_sleep = tokio::time::sleep_until(auth_deadline.into());
        tokio::pin!(auth_sleep);
        tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_ok() && *shutdown_rx.borrow() {
                    close_going_away(transport, Instant::now() + settings.close_budget).await;
                    return None;
                }
            }
            () = &mut auth_sleep => {
                close_with_error(
                    transport,
                    ErrorCode::Unauthenticated,
                    CLOSE_UNAUTHENTICATED,
                    &ctx.request_id,
                    Instant::now() + settings.write_timeout,
                ).await;
                return None;
            }
            frame = transport.recv() => {
                let inbound = frame?;
                if let Inbound::Text(ref text) = inbound
                    && text.len() > MAX_TEXT_BYTES
                {
                    close_with_error(
                        transport,
                        ErrorCode::PayloadTooLarge,
                        CLOSE_TOO_LARGE,
                        &ctx.request_id,
                        Instant::now() + settings.write_timeout,
                    ).await;
                    return None;
                }
                if !matches!(inbound, Inbound::Pong) && !rate.check_and_record(Instant::now()) {
                    close_with_error(
                        transport,
                        ErrorCode::RateLimited,
                        CLOSE_RATE_LIMITED,
                        &ctx.request_id,
                        Instant::now() + settings.write_timeout,
                    ).await;
                    return None;
                }
                match inbound {
                    Inbound::Ping | Inbound::Pong => {}
                    Inbound::Binary => {
                        close_with_error(
                            transport,
                            ErrorCode::Unauthenticated,
                            CLOSE_UNAUTHENTICATED,
                            &ctx.request_id,
                            Instant::now() + settings.write_timeout,
                        ).await;
                        return None;
                    }
                    Inbound::Text(text) => match ClientFrame::parse(&text) {
                        Some(ClientFrame::Auth { ticket }) => return Some(ticket),
                        _ => {
                            close_with_error(
                                transport,
                                ErrorCode::Unauthenticated,
                                CLOSE_UNAUTHENTICATED,
                                &ctx.request_id,
                                Instant::now() + settings.write_timeout,
                            ).await;
                            return None;
                        }
                    },
                }
            }
        }
    }
}

async fn verify_session_for_auth<T: Transport>(
    gateway: &Gateway,
    transport: &mut T,
    ctx: &SocketContext,
    session_id: uuid::Uuid,
    shutdown_rx: &mut watch::Receiver<bool>,
    disconnect_rx: &mut watch::Receiver<bool>,
) -> Option<achilles_auth::SessionContext> {
    let settings = &gateway.settings;
    let check_fut = gateway.check_session(session_id);
    tokio::pin!(check_fut);
    let result = loop {
        tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_ok() && *shutdown_rx.borrow() {
                    close_going_away(transport, Instant::now() + settings.close_budget).await;
                    return None;
                }
            }
            res = disconnect_rx.changed() => {
                if res.is_ok() && *disconnect_rx.borrow() {
                    close_with_error(
                        transport,
                        ErrorCode::Unauthenticated,
                        CLOSE_UNAUTHENTICATED,
                        &ctx.request_id,
                        Instant::now() + settings.close_budget,
                    ).await;
                    return None;
                }
            }
            res = &mut check_fut => break res,
        }
    };

    match result {
        Ok(session) => Some(session),
        Err(SessionCheckError::Inactive) => {
            close_with_error(
                transport,
                ErrorCode::Unauthenticated,
                CLOSE_UNAUTHENTICATED,
                &ctx.request_id,
                Instant::now() + settings.write_timeout,
            )
            .await;
            None
        }
        Err(SessionCheckError::Unavailable) => {
            tracing::warn!(
                request_id = %ctx.request_id,
                code = "unavailable",
                "ws dependency unavailable"
            );
            close_with_error(
                transport,
                ErrorCode::Unavailable,
                CLOSE_TRY_AGAIN,
                &ctx.request_id,
                Instant::now() + settings.write_timeout,
            )
            .await;
            None
        }
    }
}
