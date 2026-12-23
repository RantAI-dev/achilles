//! The document socket loop (W4-3 PR B, plan items 9, 10, 14 and 17). One socket runs from its first
//! frame to its close: the auth frame, the ticket, the claim, the access check and the HELLO. A
//! joined socket then runs the ready loop in `ready.rs`.

mod queue;
mod ready;

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_realtime::registry::{Admission, ClaimError, SocketKind, SocketLease, SocketRegistry};
use achilles_realtime::ticket::{TicketScope, TicketStore};
use serde::Deserialize;
use tokio::sync::{mpsc::UnboundedSender, oneshot};
use tokio::time::Instant;
use uuid::Uuid;
use yrs::StateVector;
use yrs::updates::decoder::Decode;

use crate::access::{AccessError, DocumentAccess};
use crate::config::CollabConfig;
use crate::manager::RoomManager;
use crate::outbox::Outbox;
use crate::protocol::{
    CLOSE_FORBIDDEN, CLOSE_GOING_AWAY, CLOSE_INVALID_FRAME, CLOSE_MESSAGE_TOO_BIG, CLOSE_TIMEOUT,
    CLOSE_TRY_AGAIN_LATER, CLOSE_UNAUTHORIZED, ClientFrame, Close, decode_client_frame,
};
use crate::room::{Join, JoinReply, RoomMsg};
use crate::transport::{DocInbound, DocTransport};
use ready::{Joined, wait_true};

/// The largest auth frame, in bytes. A ticket is far smaller; a bigger text is not an auth frame.
const AUTH_FRAME_MAX_BYTES: usize = 4096;
/// How many times a join is retried when its room ends before it answers.
const MAX_JOIN_ATTEMPTS: u32 = 3;
/// How many times a stale-epoch join checks access again before the socket closes 1013.
const MAX_EPOCH_RETRIES: u32 = 5;

/// Runs one document socket on `transport` for `asset_id` until it closes. `admission` is the slot
/// the server's upgrade took; `origin` is the request's Origin header. Returns once the socket has
/// sent its last frame, left its room and waited for the client's own close.
pub async fn run_document_socket<T: DocTransport>(
    manager: Arc<RoomManager>,
    mut transport: T,
    registry: Arc<SocketRegistry>,
    mut admission: Admission,
    tickets: Arc<TicketStore>,
    asset_id: Uuid,
    origin: String,
) {
    let config = manager.config().clone();
    let outbox = Outbox::new(config.outbound_queue_bytes);
    let ctx = Context {
        conn: Uuid::now_v7(),
        manager,
        registry,
        tickets,
        asset_id,
        origin,
        config,
        outbox: Arc::clone(&outbox),
    };
    match handshake(&mut transport, &ctx, &mut admission).await {
        Ok(joined) => ready::serve(&mut transport, joined).await,
        Err(close) => {
            outbox.close_dropping_queued(close);
            ready::flush(&mut transport, &outbox).await;
        }
    }
    // The person's slot is free and the room is left by now. A socket refused before it was
    // authenticated keeps its waiting slot, so that the limit on such connections covers this wait
    // too. Neither may hold up a shutdown.
    let Some(_place) = ctx.manager.linger_place() else {
        return;
    };
    let mut shutdown = ctx.registry.subscribe_shutdown();
    tokio::select! {
        biased;
        () = wait_true(&mut shutdown) => {}
        () = transport.linger() => {}
    }
}

/// What one socket needs from the server while it handshakes.
struct Context {
    conn: Uuid,
    manager: Arc<RoomManager>,
    registry: Arc<SocketRegistry>,
    tickets: Arc<TicketStore>,
    asset_id: Uuid,
    origin: String,
    config: CollabConfig,
    outbox: Arc<Outbox>,
}

#[derive(Deserialize)]
struct AuthFrame {
    #[serde(rename = "type")]
    kind: String,
    ticket: String,
}

/// Runs the handshake. The error is the close the socket sends.
async fn handshake<T: DocTransport>(
    transport: &mut T,
    ctx: &Context,
    admission: &mut Admission,
) -> Result<Joined, Close> {
    let ticket = receive_auth(transport, ctx).await?;
    let session = ctx
        .tickets
        .redeem_scoped(
            &ticket,
            &ctx.origin,
            TicketScope::Document {
                asset_id: ctx.asset_id,
            },
        )
        .map_err(|_| Close::coded(CLOSE_UNAUTHORIZED))?;
    let lease = ctx
        .registry
        .claim(admission, SocketKind::Document, &session)
        .map_err(|error| match error {
            ClaimError::LimitReached => Close::coded(crate::protocol::CLOSE_RATE_LIMITED),
            ClaimError::ShuttingDown => Close::plain(CLOSE_GOING_AWAY),
        })?;
    admission.release_waiting();
    // The epoch is read before the check: a recheck that runs after the read makes the join
    // stale, and the room refuses it until the access is checked again under the new epoch.
    let epoch = ctx.manager.access_epoch();
    let access = match ctx.manager.check_access(&session, ctx.asset_id).await {
        Ok(Some(access)) => access,
        Ok(None) => return Err(Close::coded(CLOSE_FORBIDDEN)),
        Err(AccessError::Unavailable) => return Err(Close::plain(CLOSE_TRY_AGAIN_LATER)),
    };
    let (generation, state_vector) = receive_hello(transport, ctx, &lease, &session).await?;
    let room = join(
        ctx,
        &lease,
        &session,
        &access,
        epoch,
        generation,
        state_vector,
    )
    .await?;
    Ok(Joined::new(ready::Parts {
        conn: ctx.conn,
        asset_id: ctx.asset_id,
        user_id: session.user_id,
        room,
        outbox: Arc::clone(&ctx.outbox),
        lease,
        manager: Arc::clone(&ctx.manager),
        config: ctx.config.clone(),
    }))
}

/// The first frame must be the auth text frame, carrying the ticket.
async fn receive_auth<T: DocTransport>(transport: &mut T, ctx: &Context) -> Result<String, Close> {
    let mut shutdown = ctx.registry.subscribe_shutdown();
    let deadline = Instant::now() + ctx.config.auth_timeout;
    loop {
        let inbound = tokio::select! {
            biased;
            () = wait_true(&mut shutdown) => return Err(Close::plain(CLOSE_GOING_AWAY)),
            () = tokio::time::sleep_until(deadline) => return Err(Close::coded(CLOSE_TIMEOUT)),
            inbound = transport.recv() => inbound,
        };
        match inbound {
            None => return Err(Close::plain(CLOSE_GOING_AWAY)),
            Some(DocInbound::Ping | DocInbound::Pong) => {}
            Some(DocInbound::Binary(_)) => return Err(Close::coded(CLOSE_UNAUTHORIZED)),
            Some(DocInbound::Text(text)) => {
                if text.len() > AUTH_FRAME_MAX_BYTES {
                    return Err(Close::plain(CLOSE_MESSAGE_TOO_BIG));
                }
                let frame: AuthFrame =
                    serde_json::from_str(&text).map_err(|_| Close::coded(CLOSE_UNAUTHORIZED))?;
                if frame.kind != "auth" {
                    return Err(Close::coded(CLOSE_UNAUTHORIZED));
                }
                return Ok(frame.ticket);
            }
        }
    }
}

/// The first binary frame after auth must be the HELLO with the client's state vector.
async fn receive_hello<T: DocTransport>(
    transport: &mut T,
    ctx: &Context,
    lease: &SocketLease,
    session: &SessionContext,
) -> Result<(i64, StateVector), Close> {
    let mut disconnect = lease.disconnect_rx();
    let mut shutdown = lease.shutdown_rx();
    let deadline = Instant::now() + ctx.config.hello_timeout;
    loop {
        let inbound = tokio::select! {
            biased;
            () = wait_true(&mut disconnect) => return Err(Close::coded(CLOSE_UNAUTHORIZED)),
            () = wait_true(&mut shutdown) => return Err(Close::plain(CLOSE_GOING_AWAY)),
            () = tokio::time::sleep_until(deadline) => return Err(Close::coded(CLOSE_TIMEOUT)),
            inbound = transport.recv() => inbound,
        };
        match inbound {
            None => return Err(Close::plain(CLOSE_GOING_AWAY)),
            Some(DocInbound::Ping | DocInbound::Pong) => {}
            Some(DocInbound::Text(_)) => return Err(invalid(ctx, session)),
            Some(DocInbound::Binary(bytes)) => {
                if bytes.len() > ctx.config.max_frame_bytes {
                    return Err(Close::plain(CLOSE_MESSAGE_TOO_BIG));
                }
                let ClientFrame::Hello {
                    generation,
                    state_vector,
                } = decode_client_frame(&bytes).map_err(|_| invalid(ctx, session))?
                else {
                    return Err(invalid(ctx, session));
                };
                let sv =
                    StateVector::decode_v1(&state_vector).map_err(|_| invalid(ctx, session))?;
                return Ok((generation, sv));
            }
        }
    }
}

/// A frame the protocol does not allow: the socket is closed 4400, and the user gets a strike.
fn invalid(ctx: &Context, session: &SessionContext) -> Close {
    ctx.manager.record_strike(ctx.asset_id, session.user_id);
    Close::coded(CLOSE_INVALID_FRAME)
}

/// Joins the room of the asset. A room that ends before it answers is retried on a new room. A
/// join the room refuses as stale (a recheck ran since the check) checks access again under the
/// new epoch, at most [`MAX_EPOCH_RETRIES`] times.
async fn join(
    ctx: &Context,
    lease: &SocketLease,
    session: &SessionContext,
    access: &DocumentAccess,
    epoch: u64,
    generation: i64,
    state_vector: StateVector,
) -> Result<UnboundedSender<RoomMsg>, Close> {
    let mut access = access.clone();
    let mut epoch = epoch;
    let mut attempts = 0_u32;
    let mut stale_retries = 0_u32;
    loop {
        attempts += 1;
        let room = ctx
            .manager
            .route(ctx.asset_id, access.org_id, access.kind, session.user_id)?;
        let (reply, answer) = oneshot::channel::<JoinReply>();
        let join = Join {
            conn: ctx.conn,
            user_id: session.user_id,
            epoch,
            generation,
            state_vector: state_vector.clone(),
            access: access.clone(),
            session: lease.session_rx(),
            outbox: Arc::clone(&ctx.outbox),
            reply,
        };
        let mut stale = false;
        if room.send(RoomMsg::Join(Box::new(join))).is_ok() {
            match answer.await {
                Ok(JoinReply::Admitted) => return Ok(room),
                Ok(JoinReply::Refused(close)) => return Err(close),
                Ok(JoinReply::StaleEpoch) => stale = true,
                Err(_) => {}
            }
        }
        if stale {
            if stale_retries >= MAX_EPOCH_RETRIES {
                return Err(Close::plain(CLOSE_TRY_AGAIN_LATER));
            }
            stale_retries += 1;
            epoch = ctx.manager.access_epoch();
            access = match ctx.manager.check_access(session, ctx.asset_id).await {
                Ok(Some(access)) => access,
                Ok(None) => return Err(Close::coded(CLOSE_FORBIDDEN)),
                Err(AccessError::Unavailable) => {
                    return Err(Close::plain(CLOSE_TRY_AGAIN_LATER));
                }
            };
            continue;
        }
        if attempts >= MAX_JOIN_ATTEMPTS {
            return Err(Close::plain(CLOSE_TRY_AGAIN_LATER));
        }
    }
}
