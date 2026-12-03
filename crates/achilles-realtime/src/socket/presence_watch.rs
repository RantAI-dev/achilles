//! Ready-state `presence.watch` handling, watcher tasks, and visibility revalidation.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::SessionContext;
use achilles_core::error_codes::ErrorCode;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::bus::{BusMessage, BusSubscription, Lagged, Topic};
use crate::gateway::{ClaimedSlot, Gateway, SessionCheckError, SocketContext};
use crate::protocol::{
    CLOSE_GOING_AWAY, CLOSE_INVALID, CLOSE_TRY_AGAIN, CLOSE_UNAUTHENTICATED, MAX_WATCHED_USERS,
    PresenceEntry, PresenceStatus, ServerFrame,
};
use crate::socket::queue::{OutboundQueue, QueuedFrame};
use crate::socket::ready::SocketEndReason;
use crate::socket::writer::{WriteStop, close_going_away, close_with_error, send_frame};
use crate::socket::{Outbound, Transport};

pub(crate) struct WatcherHandle {
    stop_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl WatcherHandle {
    pub(crate) async fn stop(self) {
        let _ = self.stop_tx.send(true);
        let _ = self.task.await;
    }
}

pub(crate) struct ControlContext<'a> {
    pub(crate) gateway: &'a Arc<Gateway>,
    pub(crate) ctx: &'a SocketContext,
    pub(crate) claimed: &'a ClaimedSlot,
    pub(crate) shutdown_rx: &'a mut watch::Receiver<bool>,
    pub(crate) disconnect_rx: &'a mut watch::Receiver<bool>,
}

pub(crate) async fn handle_presence_watch<T: Transport>(
    ctrl: &mut ControlContext<'_>,
    transport: &mut T,
    session: &SessionContext,
    raw_ids: &[String],
    watched_order: &mut Vec<Uuid>,
    watchers: &mut HashMap<Uuid, WatcherHandle>,
    queue: &Arc<OutboundQueue>,
) -> Option<SocketEndReason> {
    let settings = &ctrl.gateway.settings;
    let Some(ordered_unique) = parse_watch_ids(raw_ids) else {
        queue.clear_and_close();
        close_with_error(
            transport,
            ErrorCode::InvalidRequest,
            CLOSE_INVALID,
            &ctrl.ctx.request_id,
            Instant::now() + settings.write_timeout,
        )
        .await;
        return Some(SocketEndReason {
            code: "invalid_request",
            close_code: Some(CLOSE_INVALID),
        });
    };

    // (1) Drop old presence subscriptions and purge every queued presence.changed.
    watched_order.clear();
    stop_all_watchers(watchers).await;
    queue.purge_all_presence();

    if ordered_unique.is_empty() {
        let snapshot = ServerFrame::PresenceSnapshot { users: Vec::new() }.to_text();
        if let Err(stop) = send_frame(
            transport,
            Outbound::Text(snapshot),
            settings.write_timeout,
            settings.close_budget,
            ctrl.shutdown_rx,
            ctrl.disconnect_rx,
        )
        .await
        {
            return Some(finish_write_stop(transport, queue, ctrl.ctx, stop).await);
        }
        return None;
    }

    // (2) Run visibility, then subscribe to each new visible id while holding un-forwarded.
    let visible_set = match await_with_control(
        ctrl.gateway.visibility.visible(session, &ordered_unique),
        ctrl.shutdown_rx,
        ctrl.disconnect_rx,
        transport,
        ctrl.ctx,
        settings.close_budget,
        queue,
    )
    .await
    {
        Ok(Ok(set)) => set,
        Ok(Err(_)) => {
            tracing::warn!(
                request_id = %ctrl.ctx.request_id,
                code = "unavailable",
                "ws dependency unavailable"
            );
            queue.clear_and_close();
            close_with_error(
                transport,
                ErrorCode::Unavailable,
                CLOSE_TRY_AGAIN,
                &ctrl.ctx.request_id,
                Instant::now() + settings.write_timeout,
            )
            .await;
            return Some(SocketEndReason {
                code: "unavailable",
                close_code: Some(CLOSE_TRY_AGAIN),
            });
        }
        Err(end) => return Some(end),
    };

    let visible_ordered: Vec<Uuid> = ordered_unique
        .into_iter()
        .filter(|id| visible_set.contains(id))
        .collect();
    let mut pending_subs = Vec::with_capacity(visible_ordered.len());
    for &id in &visible_ordered {
        let sub = ctrl.gateway.bus.subscribe(&Topic::Presence { user_id: id });
        pending_subs.push((id, sub));
    }

    // (3) Read each status, build the snapshot, and record initial status for deduplication.
    let mut snapshot_entries = Vec::with_capacity(pending_subs.len());
    let mut initial_statuses = Vec::with_capacity(pending_subs.len());
    for (id, sub) in pending_subs {
        let status = ctrl.gateway.presence_of(id);
        snapshot_entries.push(PresenceEntry {
            user_id: id,
            status,
        });
        initial_statuses.push((id, sub, status));
    }

    // (4) Write the snapshot directly.
    let snapshot_text = ServerFrame::PresenceSnapshot {
        users: snapshot_entries,
    }
    .to_text();
    if let Err(stop) = send_frame(
        transport,
        Outbound::Text(snapshot_text),
        settings.write_timeout,
        settings.close_budget,
        ctrl.shutdown_rx,
        ctrl.disconnect_rx,
    )
    .await
    {
        return Some(finish_write_stop(transport, queue, ctrl.ctx, stop).await);
    }

    // (5) Start forwarding the new subscriptions into the queue.
    *watched_order = visible_ordered;
    for (id, sub, initial_status) in initial_statuses {
        watchers.insert(
            id,
            spawn_presence_forwarder(id, sub, initial_status, Arc::clone(queue)),
        );
    }
    None
}

pub(crate) async fn revalidate_tick<T: Transport>(
    ctrl: &mut ControlContext<'_>,
    transport: &mut T,
    session: &mut SessionContext,
    watched_order: &mut Vec<Uuid>,
    watchers: &mut HashMap<Uuid, WatcherHandle>,
    queue: &Arc<OutboundQueue>,
) -> Option<SocketEndReason> {
    let settings = &ctrl.gateway.settings;
    let check_res = await_with_control(
        ctrl.gateway.sessions.session_by_id(session.session_id),
        ctrl.shutdown_rx,
        ctrl.disconnect_rx,
        transport,
        ctrl.ctx,
        settings.close_budget,
        queue,
    )
    .await;

    let new_session = match check_res {
        Ok(Ok(s)) => s,
        Ok(Err(SessionCheckError::Inactive)) => {
            queue.clear_and_close();
            close_with_error(
                transport,
                ErrorCode::Unauthenticated,
                CLOSE_UNAUTHENTICATED,
                &ctrl.ctx.request_id,
                Instant::now() + settings.close_budget,
            )
            .await;
            return Some(SocketEndReason {
                code: "unauthenticated",
                close_code: Some(CLOSE_UNAUTHENTICATED),
            });
        }
        Ok(Err(SessionCheckError::Unavailable)) => {
            tracing::warn!(
                request_id = %ctrl.ctx.request_id,
                code = "unavailable",
                "ws dependency unavailable"
            );
            return None;
        }
        Err(end) => return Some(end),
    };

    *session = new_session;
    if ctrl.claimed.update_org_and_is_disconnected(session.org_id) {
        queue.clear_and_close();
        close_with_error(
            transport,
            ErrorCode::Unauthenticated,
            CLOSE_UNAUTHENTICATED,
            &ctrl.ctx.request_id,
            Instant::now() + settings.close_budget,
        )
        .await;
        return Some(SocketEndReason {
            code: "unauthenticated",
            close_code: Some(CLOSE_UNAUTHENTICATED),
        });
    }

    if watched_order.is_empty() {
        return None;
    }

    let vis_res = await_with_control(
        ctrl.gateway.visibility.visible(session, watched_order),
        ctrl.shutdown_rx,
        ctrl.disconnect_rx,
        transport,
        ctrl.ctx,
        settings.close_budget,
        queue,
    )
    .await;

    let visible_set = match vis_res {
        Ok(Ok(set)) => set,
        Ok(Err(_)) => {
            tracing::warn!(
                request_id = %ctrl.ctx.request_id,
                code = "unavailable",
                "ws dependency unavailable"
            );
            return None;
        }
        Err(end) => return Some(end),
    };

    let mut dropped = Vec::new();
    watched_order.retain(|id| {
        if visible_set.contains(id) {
            true
        } else {
            dropped.push(*id);
            false
        }
    });
    for id in dropped {
        if let Some(handle) = watchers.remove(&id) {
            handle.stop().await;
        }
    }
    queue.purge_presence_except(&visible_set);
    None
}

pub(crate) async fn finish_write_stop<T: Transport>(
    transport: &mut T,
    queue: &OutboundQueue,
    ctx: &SocketContext,
    stop: WriteStop,
) -> SocketEndReason {
    queue.clear_and_close();
    match stop {
        WriteStop::Shutdown(deadline) => {
            close_going_away(transport, deadline).await;
            SocketEndReason {
                code: "going_away",
                close_code: Some(CLOSE_GOING_AWAY),
            }
        }
        WriteStop::Disconnect(deadline) => {
            close_with_error(
                transport,
                ErrorCode::Unauthenticated,
                CLOSE_UNAUTHENTICATED,
                &ctx.request_id,
                deadline,
            )
            .await;
            SocketEndReason {
                code: "unauthenticated",
                close_code: Some(CLOSE_UNAUTHENTICATED),
            }
        }
        WriteStop::TransportClosed => SocketEndReason {
            code: "peer_closed",
            close_code: None,
        },
        WriteStop::DropTransport => SocketEndReason {
            code: "write_timeout",
            close_code: None,
        },
    }
}

pub(crate) fn spawn_user_forwarder(
    mut sub: BusSubscription,
    queue: Arc<OutboundQueue>,
) -> WatcherHandle {
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                res = stop_rx.changed() => {
                    if res.is_err() || *stop_rx.borrow() {
                        break;
                    }
                }
                msg = sub.recv() => match msg {
                    Some(Ok(BusMessage::Event(event))) => queue.push(QueuedFrame::Event(event)),
                    Some(Ok(BusMessage::Resync)) | Some(Err(Lagged)) => queue.trigger_resync(),
                    Some(Ok(BusMessage::Presence { .. })) => {}
                    None => break,
                }
            }
        }
    });
    WatcherHandle { stop_tx, task }
}

pub(crate) async fn stop_all_watchers(watchers: &mut HashMap<Uuid, WatcherHandle>) {
    for (_, handle) in watchers.drain() {
        handle.stop().await;
    }
}

fn spawn_presence_forwarder(
    watched_user_id: Uuid,
    mut sub: BusSubscription,
    initial_status: PresenceStatus,
    queue: Arc<OutboundQueue>,
) -> WatcherHandle {
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let task = tokio::spawn(async move {
        let mut last_status = initial_status;
        loop {
            tokio::select! {
                biased;
                res = stop_rx.changed() => {
                    if res.is_err() || *stop_rx.borrow() {
                        break;
                    }
                }
                msg = sub.recv() => match msg {
                    Some(Ok(BusMessage::Presence { user_id, status })) if user_id == watched_user_id => {
                        if status != last_status {
                            last_status = status;
                            queue.push(QueuedFrame::PresenceChanged { user_id, status });
                        }
                    }
                    Some(Ok(_)) => {}
                    Some(Err(Lagged)) => queue.trigger_resync(),
                    None => break,
                }
            }
        }
    });
    WatcherHandle { stop_tx, task }
}

async fn await_with_control<F, T>(
    fut: F,
    shutdown_rx: &mut watch::Receiver<bool>,
    disconnect_rx: &mut watch::Receiver<bool>,
    transport: &mut T,
    ctx: &SocketContext,
    close_budget: Duration,
    queue: &OutboundQueue,
) -> Result<F::Output, SocketEndReason>
where
    F: Future,
    T: Transport,
{
    tokio::pin!(fut);
    loop {
        tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_ok() && *shutdown_rx.borrow() {
                    queue.clear_and_close();
                    close_going_away(transport, Instant::now() + close_budget).await;
                    return Err(SocketEndReason {
                        code: "going_away",
                        close_code: Some(CLOSE_GOING_AWAY),
                    });
                }
            }
            res = disconnect_rx.changed() => {
                if res.is_ok() && *disconnect_rx.borrow() {
                    queue.clear_and_close();
                    close_with_error(
                        transport,
                        ErrorCode::Unauthenticated,
                        CLOSE_UNAUTHENTICATED,
                        &ctx.request_id,
                        Instant::now() + close_budget,
                    )
                    .await;
                    return Err(SocketEndReason {
                        code: "unauthenticated",
                        close_code: Some(CLOSE_UNAUTHENTICATED),
                    });
                }
            }
            out = &mut fut => return Ok(out),
        }
    }
}

fn parse_watch_ids(raw: &[String]) -> Option<Vec<Uuid>> {
    let mut seen = HashSet::with_capacity(raw.len().min(MAX_WATCHED_USERS));
    let mut ordered = Vec::with_capacity(raw.len().min(MAX_WATCHED_USERS));
    for item in raw {
        let id = Uuid::parse_str(item).ok()?;
        if seen.insert(id) {
            if ordered.len() >= MAX_WATCHED_USERS {
                return None;
            }
            ordered.push(id);
        }
    }
    Some(ordered)
}
