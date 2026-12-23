//! The ready loop of a joined document socket (W4-3 PR B, plan items 10, 14 and 17). It writes what
//! the room queues, reads the member's frames into the room, and ends the socket when a close is
//! queued, the peer goes, or the room is gone. Its last act is to leave the room. Updates reach the
//! room through the socket's queue (`queue.rs`); awareness goes to it at once.

use std::sync::Arc;
use std::time::Duration;

use achilles_realtime::registry::SocketLease;
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc::UnboundedSender, watch};
use tokio::time::{Instant, MissedTickBehavior};
use uuid::Uuid;

/// How long one write may take before the socket ends. A peer that stops reading must not hold
/// its socket (or outlive its logout) forever.
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a send already under way may still take to finish once a disconnect or a shutdown
/// arrives, and the one deadline the closing writes share. The gateway's close budget
/// (`achilles_realtime` settings): dropping the send's future mid-write would leave a half
/// frame in front of the close on a real transport.
const CLOSE_BUDGET: Duration = Duration::from_secs(1);
/// How often the server pings a joined socket. Any inbound message is activity; a peer that
/// only reads is kept alive by answering these, well inside its 90 s idle timeout.
const PING_INTERVAL: Duration = Duration::from_secs(25);

use super::queue::UpdateQueue;
use crate::budget::SocketBudget;
use crate::config::CollabConfig;
use crate::lanes::Turn;
use crate::manager::RoomManager;
use crate::outbox::{Next, Outbox};
use crate::protocol::{
    CLOSE_GOING_AWAY, CLOSE_INVALID_FRAME, CLOSE_MESSAGE_TOO_BIG, CLOSE_RATE_LIMITED,
    CLOSE_TIMEOUT, CLOSE_TRY_AGAIN_LATER, CLOSE_UNAUTHORIZED, ClientFrame, Close,
    decode_client_frame,
};
use crate::room::{PendingUpdate, RoomMsg};
use crate::transport::{DocInbound, DocOutbound, DocTransport};

/// What the handshake hands the ready loop.
pub(super) struct Parts {
    pub(super) conn: Uuid,
    pub(super) asset_id: Uuid,
    pub(super) user_id: Uuid,
    pub(super) room: UnboundedSender<RoomMsg>,
    pub(super) outbox: Arc<Outbox>,
    pub(super) lease: SocketLease,
    pub(super) manager: Arc<RoomManager>,
    pub(super) config: CollabConfig,
}

/// A joined socket: the room it is in, its outbound queue and its inbound limits.
pub(super) struct Joined {
    conn: Uuid,
    asset_id: Uuid,
    user_id: Uuid,
    room: UnboundedSender<RoomMsg>,
    outbox: Arc<Outbox>,
    /// Kept alive for the socket's life: its drop frees the registry slot.
    lease: SocketLease,
    manager: Arc<RoomManager>,
    config: CollabConfig,
    budget: SocketBudget,
    /// One permit per frame the room has not finished with (plan item 14).
    inflight: Arc<Semaphore>,
    /// The updates read and not yet handed to the room.
    queue: UpdateQueue,
    deadline: Instant,
    /// The idle clock stands: the queue waits and keeps the socket from reading.
    idle_held: bool,
}

impl Joined {
    pub(super) fn new(parts: Parts) -> Self {
        let now = Instant::now();
        let config = parts.config;
        let queue = UpdateQueue::new(parts.manager.lane(parts.user_id));
        Self {
            conn: parts.conn,
            asset_id: parts.asset_id,
            user_id: parts.user_id,
            room: parts.room,
            outbox: parts.outbox,
            lease: parts.lease,
            manager: parts.manager,
            budget: SocketBudget::new(
                config.frame_rate_per_sec,
                config.frame_rate_burst,
                config.byte_rate_per_sec,
                config.byte_rate_burst,
                now,
            ),
            inflight: Arc::new(Semaphore::new(config.inbound_frames)),
            queue,
            deadline: now + config.idle_timeout,
            idle_held: false,
            config,
        }
    }

    fn on_inbound(&mut self, inbound: DocInbound) {
        self.deadline = Instant::now() + self.config.idle_timeout;
        match inbound {
            // A ping or pong is a frame like any other: it counts against the frame budget
            // (at length zero), so a peer flooding control frames is closed like any other
            // over-budget socket.
            DocInbound::Ping | DocInbound::Pong => {
                if !self.budget.admit(0, Instant::now()) {
                    self.outbox
                        .close_dropping_queued(Close::coded(CLOSE_RATE_LIMITED));
                }
            }
            DocInbound::Text(_) => self.invalid(),
            DocInbound::Binary(bytes) => self.on_frame(bytes),
        }
    }

    fn on_frame(&mut self, bytes: Vec<u8>) {
        if bytes.len() > self.config.max_frame_bytes {
            self.outbox
                .close_dropping_queued(Close::plain(CLOSE_MESSAGE_TOO_BIG));
            return;
        }
        if !self.budget.admit(bytes.len(), Instant::now()) {
            self.outbox
                .close_dropping_queued(Close::coded(CLOSE_RATE_LIMITED));
            return;
        }
        let Ok(frame) = decode_client_frame(&bytes) else {
            self.invalid();
            return;
        };
        match frame {
            ClientFrame::Hello { .. } => self.invalid(),
            ClientFrame::Update { generation, update } => {
                if let Some(permit) = self.permit() {
                    self.queue.push(generation, update, permit);
                }
            }
            ClientFrame::Awareness { json } => {
                let Some(state) = awareness_state(&json, self.config.awareness_max_bytes) else {
                    self.invalid();
                    return;
                };
                if let Some(permit) = self.permit() {
                    let _ = self.room.send(RoomMsg::Awareness {
                        conn: self.conn,
                        state,
                        _permit: permit,
                    });
                }
            }
        }
    }

    /// Hands the front update to the room, with the turn that came for it.
    fn hand_over(&mut self, turn: Turn) {
        let Some(update) = self.queue.pop() else {
            return;
        };
        let _ = self.room.send(RoomMsg::Update(PendingUpdate {
            conn: self.conn,
            generation: update.generation,
            bytes: update.update,
            turn,
            deadline: update.deadline,
            _permit: update.permit,
        }));
    }

    /// While a waiting queue keeps the socket from reading, silence means nothing: the idle
    /// clock stands, and starts again with the reading. The queue's deadline ends the wait.
    fn hold_idle_clock(&mut self, held: bool) {
        if self.idle_held && !held {
            self.deadline = Instant::now() + self.config.idle_timeout;
        }
        self.idle_held = held;
    }

    /// A frame the protocol does not allow: the socket is closed 4400, and the user gets a strike.
    fn invalid(&self) {
        self.manager.record_strike(self.asset_id, self.user_id);
        self.outbox
            .close_dropping_queued(Close::coded(CLOSE_INVALID_FRAME));
    }

    /// A permit for one frame. The loop only reads while one is free, so this fails only if the
    /// count was taken in between, which closes the socket rather than queue past the bound.
    fn permit(&self) -> Option<OwnedSemaphorePermit> {
        if let Ok(permit) = Arc::clone(&self.inflight).try_acquire_owned() {
            Some(permit)
        } else {
            self.outbox
                .close_dropping_queued(Close::coded(CLOSE_RATE_LIMITED));
            None
        }
    }
}

/// The awareness state a client sent: empty clears it, otherwise it must be a JSON object within
/// the size bound. `None` for anything else.
fn awareness_state(json: &[u8], max_bytes: usize) -> Option<Value> {
    if json.is_empty() {
        return Some(Value::Null);
    }
    if json.len() > max_bytes {
        return None;
    }
    match serde_json::from_slice::<Value>(json) {
        Ok(value @ Value::Object(_)) => Some(value),
        _ => None,
    }
}

/// Sends the member's `Leave` when the guard drops: a task abort or panic never reaches the end
/// of `serve`, and without this the room would keep the member forever.
struct LeaveGuard {
    room: UnboundedSender<RoomMsg>,
    conn: Uuid,
    outbox: Arc<Outbox>,
}

impl Drop for LeaveGuard {
    fn drop(&mut self) {
        // A slot can come before the room reads the leave: the closed queue tells it that this
        // socket is gone, so that nothing it left waiting is applied.
        self.outbox
            .close_dropping_queued(Close::plain(CLOSE_GOING_AWAY));
        let _ = self.room.send(RoomMsg::Leave { conn: self.conn });
    }
}

/// Runs the ready loop until the socket closes. Queued frames are written one at a time, each
/// racing the disconnect, the shutdown and the write timeout, so a peer that stops reading never
/// delays a close that matters.
pub(super) async fn serve<T: DocTransport>(transport: &mut T, mut joined: Joined) {
    let _leave_guard = LeaveGuard {
        room: joined.room.clone(),
        conn: joined.conn,
        outbox: Arc::clone(&joined.outbox),
    };
    let outbox = Arc::clone(&joined.outbox);
    let room = joined.room.clone();
    let inflight = Arc::clone(&joined.inflight);
    let mut disconnect = joined.lease.disconnect_rx();
    let mut shutdown = joined.lease.shutdown_rx();
    let mut room_closed = outbox.closed_signal();
    let mut ping = tokio::time::interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // One biased select, in this order: the urgent signals, the queued updates, reading, the
    // idle deadline, the ping, and last the next queued message. A queue that never empties
    // therefore cannot starve reading, pings or the idle clock, and one turn writes one
    // message. Nothing is read once a close is queued.
    loop {
        // Read once: a permit that returns after this wakes `wait_permit`.
        let permits_free = inflight.available_permits() > 0;
        let readable = permits_free && !joined.queue.is_full();
        let waits = joined.queue.deadline();
        joined.hold_idle_clock(waits.is_some() && !readable);
        let (deadline, idle_held) = (joined.deadline, joined.idle_held);
        tokio::select! {
            biased;
            () = wait_true(&mut disconnect) => {
                finish_urgent(transport, &outbox, Close::coded(CLOSE_UNAUTHORIZED)).await;
                break;
            }
            () = wait_true(&mut shutdown) => {
                finish_urgent(transport, &outbox, Close::plain(CLOSE_GOING_AWAY)).await;
                break;
            }
            // A room that ended without closing this member (or before its close was queued)
            // closes it at once, dropping what is still queued. A close the room already
            // queued is drained by the last branch instead.
            () = room.closed(), if !outbox.is_closed() => {
                finish_urgent(transport, &outbox, Close::plain(CLOSE_TRY_AGAIN_LATER)).await;
                break;
            }
            () = tokio::time::sleep_until(waits.unwrap_or(deadline)),
                if waits.is_some() && !outbox.is_closed() =>
            {
                outbox.close_dropping_queued(Close::plain(CLOSE_TRY_AGAIN_LATER));
            }
            // Above reading. The queue keeps the wait, so its place holds however often
            // another branch runs.
            turn = joined.queue.turn(), if waits.is_some() && !outbox.is_closed() => {
                joined.hand_over(turn);
            }
            inbound = transport.recv(), if readable && !outbox.is_closed() => match inbound {
                Some(inbound) => joined.on_inbound(inbound),
                None => break,
            },
            // While no permit is free the recv above is disabled, and nothing else in this
            // select wakes when one comes back: wait for a permit to free, then loop round
            // and read. The permit taken here is given straight back.
            () = wait_permit(&inflight), if !permits_free && !outbox.is_closed() => {},
            () = tokio::time::sleep_until(deadline), if !idle_held && !outbox.is_closed() => {
                outbox.close_dropping_queued(Close::coded(CLOSE_TIMEOUT))
            },
            _ = ping.tick(), if !outbox.is_closed() => {
                let outcome = write_raced(
                    transport,
                    DocOutbound::Ping,
                    &mut disconnect,
                    &mut shutdown,
                    &mut room_closed,
                )
                .await;
                if after_write(outcome, transport, &outbox).await {
                    break;
                }
            }
            () = wait_queued(&outbox) => {
                // One lock decides what happens next: a close queued since the wait began
                // (by the room or by the idle branch) goes to drain_close, so its ERROR
                // frame is written ahead of the close; otherwise the next frame is written.
                match outbox.next() {
                    Next::Closed => {
                        drain_close(transport, &outbox).await;
                        break;
                    }
                    Next::Frame(message) => {
                        #[cfg(feature = "test-support")]
                        if let Some(gate) = joined.manager.serve_pause() {
                            gate.park().await;
                        }
                        let outcome = write_raced(
                            transport,
                            message,
                            &mut disconnect,
                            &mut shutdown,
                            &mut room_closed,
                        )
                        .await;
                        if after_write(outcome, transport, &outbox).await {
                            break;
                        }
                    }
                    Next::Empty => {}
                }
            }
        }
    }
    // The leave itself is the guard's drop, just below.
}

/// Writes the queued urgent close (dropping every frame still queued) and ends the socket.
async fn finish_urgent<T: DocTransport>(transport: &mut T, outbox: &Outbox, close: Close) {
    outbox.close_dropping_queued(close);
    drain_close(transport, outbox).await;
}

/// Writes what is left of a closed queue — the error frame and the close — under one deadline
/// for all of them, stopping at the first failure or timeout: after that the transport is
/// dropped and nothing more is written on it.
async fn drain_close<T: DocTransport>(transport: &mut T, outbox: &Outbox) {
    let deadline = Instant::now() + CLOSE_BUDGET;
    while let Some(message) = outbox.pop() {
        let last = matches!(message, DocOutbound::Close { .. });
        match tokio::time::timeout_at(deadline, transport.send(message)).await {
            Ok(Ok(())) => {}
            _ => break,
        }
        if last {
            break;
        }
    }
}

/// Follows up a raced write. True when the socket ends now: the transport failed or timed out,
/// or a disconnect or shutdown takes effect at once (its urgent close is written first).
async fn after_write<T: DocTransport>(
    outcome: WriteOutcome,
    transport: &mut T,
    outbox: &Outbox,
) -> bool {
    match outcome {
        WriteOutcome::Written => false,
        // The transport is dropped: nothing more is written on it.
        WriteOutcome::Failed | WriteOutcome::TimedOut | WriteOutcome::Dropped => true,
        WriteOutcome::Disconnected => {
            finish_urgent(transport, outbox, Close::coded(CLOSE_UNAUTHORIZED)).await;
            true
        }
        WriteOutcome::Shutdown => {
            finish_urgent(transport, outbox, Close::plain(CLOSE_GOING_AWAY)).await;
            true
        }
        // The room's close is already queued and the frame under way finished: the error
        // frame and close behind it are what gets written now.
        WriteOutcome::RoomClosed => {
            drain_close(transport, outbox).await;
            true
        }
    }
}

/// How a raced write went.
#[derive(PartialEq, Eq)]
enum WriteOutcome {
    Written,
    /// The transport failed: the peer has gone.
    Failed,
    /// The write took longer than [`WRITE_TIMEOUT`].
    TimedOut,
    /// The session was disconnected while the write was pending (or before it started).
    Disconnected,
    /// The registry shut down while the write was pending (or before it started).
    Shutdown,
    /// The room queued a close while the write was pending (or before it started): the send
    /// under way finished within its budget, and the close behind it is written now.
    RoomClosed,
    /// A disconnect, a shutdown or a room close arrived and the send under way did not finish
    /// within [`CLOSE_BUDGET`]: the transport is dropped and nothing more is written on it.
    Dropped,
}

/// Writes one frame, racing it against the disconnect, the shutdown, a room close and the
/// write timeout. Any of the three signals gives the send under way a short budget to finish
/// (dropping its future mid-write would leave a half frame in front of the close); the close
/// is written only after the send has finished, or not at all if it has not.
async fn write_raced<T: DocTransport>(
    transport: &mut T,
    frame: DocOutbound,
    disconnect: &mut watch::Receiver<bool>,
    shutdown: &mut watch::Receiver<bool>,
    room_closed: &mut watch::Receiver<bool>,
) -> WriteOutcome {
    if *disconnect.borrow() {
        return WriteOutcome::Disconnected;
    }
    if *shutdown.borrow() {
        return WriteOutcome::Shutdown;
    }
    if *room_closed.borrow() {
        return WriteOutcome::RoomClosed;
    }
    let send = transport.send(frame);
    tokio::pin!(send);
    let reason = tokio::select! {
        biased;
        result = &mut send => return match result {
            Ok(()) => WriteOutcome::Written,
            Err(_) => WriteOutcome::Failed,
        },
        () = wait_true(disconnect) => WriteOutcome::Disconnected,
        () = wait_true(shutdown) => WriteOutcome::Shutdown,
        () = wait_true(room_closed) => WriteOutcome::RoomClosed,
        () = tokio::time::sleep(WRITE_TIMEOUT) => return WriteOutcome::TimedOut,
    };
    match tokio::time::timeout(CLOSE_BUDGET, &mut send).await {
        Ok(Ok(())) => reason,
        Ok(Err(_)) => WriteOutcome::Failed,
        Err(_) => WriteOutcome::Dropped,
    }
}

/// Resolves when the queue holds a message: a push that lands while the loop is elsewhere is
/// seen at once, and the notified wake covers a push while waiting.
async fn wait_queued(outbox: &Outbox) {
    use std::future::Future;
    use std::task::Poll;

    let notified = outbox.notified();
    tokio::pin!(notified);
    std::future::poll_fn(|cx| {
        if outbox.has_queued() {
            Poll::Ready(())
        } else {
            notified.as_mut().poll(cx)
        }
    })
    .await;
}

/// Resolves once a permit is free, giving it back at once: the loop only needed the wake-up.
async fn wait_permit(inflight: &Semaphore) {
    if let Ok(permit) = inflight.acquire().await {
        drop(permit);
    }
}

/// Writes every queued message, each within the write timeout. False once the socket is closed:
/// a close was sent, the peer went, or a write timed out.
pub(super) async fn flush<T: DocTransport>(transport: &mut T, outbox: &Outbox) -> bool {
    while let Some(message) = outbox.pop() {
        let last = matches!(message, DocOutbound::Close { .. });
        match tokio::time::timeout(WRITE_TIMEOUT, transport.send(message)).await {
            Ok(Ok(())) => {}
            _ => return false,
        }
        if last {
            return false;
        }
    }
    true
}

/// Resolves once `signal` is set. A signal whose sender is gone never fires.
pub(super) async fn wait_true(signal: &mut watch::Receiver<bool>) {
    if signal.wait_for(|set| *set).await.is_err() {
        std::future::pending::<()>().await;
    }
}
