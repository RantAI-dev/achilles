//! Ready-state socket event loop.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use achilles_auth::SessionContext;
use achilles_core::error_codes::ErrorCode;
use tokio::sync::watch;
use tokio::time::MissedTickBehavior;
use uuid::Uuid;

use crate::bus::BusSubscription;
use crate::gateway::{Gateway, SocketContext};
use crate::protocol::{
    CLOSE_GOING_AWAY, CLOSE_INVALID, CLOSE_RATE_LIMITED, CLOSE_TIMEOUT, CLOSE_TOO_LARGE,
    CLOSE_UNAUTHENTICATED, ClientFrame, MAX_TEXT_BYTES, ServerFrame,
};
use crate::registry::SocketLease;
use crate::socket::presence_watch::{
    ControlContext, WatcherHandle, finish_write_stop, handle_presence_watch, revalidate_tick,
    spawn_user_forwarder, stop_all_watchers,
};
use crate::socket::queue::OutboundQueue;
use crate::socket::rate::RateLimiter;
use crate::socket::writer::{close_going_away, close_with_error, send_frame};
use crate::socket::{Inbound, Outbound, Transport};

pub(crate) struct SocketEndReason {
    pub(crate) code: &'static str,
    pub(crate) close_code: Option<u16>,
}

pub(crate) struct ReadyInputs<'a> {
    pub(crate) gateway: &'a Arc<Gateway>,
    pub(crate) ctx: &'a SocketContext,
    pub(crate) session: SessionContext,
    pub(crate) lease: &'a SocketLease,
    pub(crate) user_sub: BusSubscription,
    pub(crate) rate: RateLimiter,
    pub(crate) shutdown_rx: &'a mut watch::Receiver<bool>,
    pub(crate) disconnect_rx: &'a mut watch::Receiver<bool>,
}

pub(crate) async fn run_ready<T: Transport>(
    mut transport: T,
    inputs: ReadyInputs<'_>,
) -> SocketEndReason {
    let ReadyInputs {
        gateway,
        ctx,
        mut session,
        lease,
        user_sub,
        mut rate,
        shutdown_rx,
        disconnect_rx,
    } = inputs;
    let settings = &gateway.settings;
    let queue = Arc::new(OutboundQueue::new(settings.queue_capacity));
    let user_forwarder = spawn_user_forwarder(user_sub, Arc::clone(&queue));
    let mut watchers: HashMap<Uuid, WatcherHandle> = HashMap::new();
    let mut watched_order: Vec<Uuid> = Vec::new();
    let mut last_inbound = Instant::now();

    let mut ping_interval = tokio::time::interval_at(
        (Instant::now() + settings.ping_interval).into(),
        settings.ping_interval,
    );
    ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);

    let mut revalidate_interval = tokio::time::interval_at(
        (Instant::now() + settings.revalidate_interval).into(),
        settings.revalidate_interval,
    );
    revalidate_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);

    let end_reason = loop {
        let idle_sleep = tokio::time::sleep_until((last_inbound + settings.idle_timeout).into());
        tokio::pin!(idle_sleep);

        tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_ok() && *shutdown_rx.borrow() {
                    queue.clear_and_close();
                    close_going_away(&mut transport, Instant::now() + settings.close_budget).await;
                    break SocketEndReason { code: "going_away", close_code: Some(CLOSE_GOING_AWAY) };
                }
            }
            res = disconnect_rx.changed() => {
                if res.is_ok() && *disconnect_rx.borrow() {
                    queue.clear_and_close();
                    close_with_error(
                        &mut transport,
                        ErrorCode::Unauthenticated,
                        CLOSE_UNAUTHENTICATED,
                        &ctx.request_id,
                        Instant::now() + settings.close_budget,
                    ).await;
                    break SocketEndReason { code: "unauthenticated", close_code: Some(CLOSE_UNAUTHENTICATED) };
                }
            }
            _ = revalidate_interval.tick() => {
                let mut ctrl = ControlContext {
                    gateway,
                    ctx,
                    lease,
                    shutdown_rx,
                    disconnect_rx,
                };
                if let Some(reason) = revalidate_tick(
                    &mut ctrl,
                    &mut transport,
                    &mut session,
                    &mut watched_order,
                    &mut watchers,
                    &queue,
                ).await {
                    break reason;
                }
                // As with the ping: a revalidation slower than its interval must not leave the
                // tick always ready.
                revalidate_interval.reset();
            }
            // Order matters with `biased` (behaviour 21): the ping before everything that can stay
            // ready, inbound frames before the idle close so a frame buffered during a slow write
            // still counts, and the idle close before the queue so a busy queue cannot starve it.
            _ = ping_interval.tick() => {
                let res = send_frame(
                    &mut transport,
                    Outbound::Ping,
                    settings.write_timeout,
                    settings.close_budget,
                    shutdown_rx,
                    disconnect_rx,
                ).await;
                if let Err(stop) = res {
                    break finish_write_stop(&mut transport, &queue, ctx, stop).await;
                }
                // Count the next interval from the end of this write, so a write slower than the
                // interval cannot leave the tick always ready.
                ping_interval.reset();
            }
            inbound_opt = transport.recv() => {
                let Some(inbound) = inbound_opt else {
                    break SocketEndReason { code: "peer_closed", close_code: None };
                };
                last_inbound = Instant::now();
                if let Inbound::Text(ref text) = inbound
                    && text.len() > MAX_TEXT_BYTES
                {
                    queue.clear_and_close();
                    close_with_error(
                        &mut transport,
                        ErrorCode::PayloadTooLarge,
                        CLOSE_TOO_LARGE,
                        &ctx.request_id,
                        Instant::now() + settings.write_timeout,
                    ).await;
                    break SocketEndReason { code: "payload_too_large", close_code: Some(CLOSE_TOO_LARGE) };
                }
                if !matches!(inbound, Inbound::Pong) && !rate.check_and_record(Instant::now()) {
                    queue.clear_and_close();
                    close_with_error(
                        &mut transport,
                        ErrorCode::RateLimited,
                        CLOSE_RATE_LIMITED,
                        &ctx.request_id,
                        Instant::now() + settings.write_timeout,
                    ).await;
                    break SocketEndReason { code: "rate_limited", close_code: Some(CLOSE_RATE_LIMITED) };
                }
                match inbound {
                    Inbound::Ping | Inbound::Pong => {}
                    Inbound::Binary => {
                        queue.clear_and_close();
                        close_with_error(
                            &mut transport,
                            ErrorCode::InvalidRequest,
                            CLOSE_INVALID,
                            &ctx.request_id,
                            Instant::now() + settings.write_timeout,
                        ).await;
                        break SocketEndReason { code: "invalid_request", close_code: Some(CLOSE_INVALID) };
                    }
                    Inbound::Text(text) => match ClientFrame::parse(&text) {
                        Some(ClientFrame::Ping {}) => {
                            let res = send_frame(
                                &mut transport,
                                Outbound::Text(ServerFrame::Pong.to_text()),
                                settings.write_timeout,
                                settings.close_budget,
                                shutdown_rx,
                                disconnect_rx,
                            ).await;
                            if let Err(stop) = res {
                                break finish_write_stop(&mut transport, &queue, ctx, stop).await;
                            }
                        }
                        Some(ClientFrame::PresenceWatch { user_ids }) => {
                            let mut ctrl = ControlContext {
                                gateway,
                                ctx,
                                lease,
                                shutdown_rx,
                                disconnect_rx,
                            };
                            if let Some(reason) = handle_presence_watch(
                                &mut ctrl,
                                &mut transport,
                                &session,
                                &user_ids,
                                &mut watched_order,
                                &mut watchers,
                                &queue,
                            ).await {
                                break reason;
                            }
                        }
                        Some(ClientFrame::Auth { .. }) | None => {
                            queue.clear_and_close();
                            close_with_error(
                                &mut transport,
                                ErrorCode::InvalidRequest,
                                CLOSE_INVALID,
                                &ctx.request_id,
                                Instant::now() + settings.write_timeout,
                            ).await;
                            break SocketEndReason { code: "invalid_request", close_code: Some(CLOSE_INVALID) };
                        }
                    },
                }
            }
            () = &mut idle_sleep => {
                queue.clear_and_close();
                close_with_error(
                    &mut transport,
                    ErrorCode::Timeout,
                    CLOSE_TIMEOUT,
                    &ctx.request_id,
                    Instant::now() + settings.write_timeout,
                ).await;
                break SocketEndReason { code: "timeout", close_code: Some(CLOSE_TIMEOUT) };
            }
            () = wait_queue(&queue) => {
                if let Some(frame) = queue.pop() {
                    let res = send_frame(
                        &mut transport,
                        Outbound::Text(frame.to_text()),
                        settings.write_timeout,
                        settings.close_budget,
                        shutdown_rx,
                        disconnect_rx,
                    ).await;
                    if let Err(stop) = res {
                        break finish_write_stop(&mut transport, &queue, ctx, stop).await;
                    }
                }
            }
        }
    };

    queue.clear_and_close();
    user_forwarder.stop().await;
    stop_all_watchers(&mut watchers).await;
    end_reason
}

async fn wait_queue(queue: &OutboundQueue) {
    let notified = queue.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if queue.has_pending() {
        return;
    }
    notified.await;
}
