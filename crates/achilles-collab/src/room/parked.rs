//! The heavy updates of a room that wait for one of the server's slots. The room goes on with
//! everything else meanwhile, and runs them in the order they came, one for each slot it gets.
//! Rooms take turns: after each of its waiting updates a room asks for a new place in the line.

use std::collections::VecDeque;
use std::future::{Future, poll_fn, ready};
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;
use uuid::Uuid;

use super::{Flow, PendingUpdate, Room};
use crate::lanes::HEAVY;
use crate::protocol::{CLOSE_TRY_AGAIN_LATER, Close};
use crate::transport::BoxFuture;

/// How long a slot waits for a busy room before it goes back: an ordinary commit is shorter.
const BUSY_GRACE: Duration = Duration::from_millis(250);

/// A room's wait for a slot, which is its place in the line for them.
pub(crate) type Wait = BoxFuture<'static, OwnedSemaphorePermit>;

/// Runs `work` with `wait` polled beside it, so that no slot stands unused for as long as a room
/// is busy. A slot that comes meanwhile is kept for [`BUSY_GRACE`] and then given back. What
/// returns is the wait the room goes on with: none once it gave a slot back.
pub(crate) async fn beside<T>(
    wait: Option<Wait>,
    work: impl Future<Output = T>,
) -> (T, Option<Wait>) {
    let mut work = pin!(work);
    let Some(mut wait) = wait else {
        return (work.await, None);
    };
    let slot = tokio::select! {
        biased;
        done = &mut work => return (done, Some(wait)),
        slot = &mut wait => slot,
    };
    tokio::select! {
        biased;
        done = &mut work => (done, Some(Box::pin(ready(slot)))),
        () = tokio::time::sleep(BUSY_GRACE) => {
            drop(slot);
            (work.await, None)
        }
    }
}

/// The slot a heavy apply runs under.
pub(crate) struct SlotFor {
    /// The one the room waited for.
    pub(crate) held: Option<OwnedSemaphorePermit>,
    /// The slots to try, unless updates of the room wait already: a new one goes behind them.
    pub(crate) free: Option<Arc<Semaphore>>,
}

impl SlotFor {
    /// The slot an apply that costs `cost` runs under, none for an ordinary edit. `Err` when
    /// it is heavy and gets no slot now.
    pub(crate) fn take(self, cost: u64) -> Result<Option<OwnedSemaphorePermit>, NoSlot> {
        if cost <= HEAVY {
            return Ok(None);
        }
        // The semaphore gives none while others wait for one, so nobody is overtaken.
        self.held
            .or_else(|| self.free?.try_acquire_owned().ok())
            .map(Some)
            .ok_or(NoSlot)
    }
}

pub(crate) struct NoSlot;

/// The waiting updates. A person has at most one, since it keeps their turn.
#[derive(Default)]
pub(crate) struct Parked {
    updates: VecDeque<PendingUpdate>,
    /// The wait for a slot. It lives as long as something waits here, and no task holds it, so
    /// dropping it gives the place up.
    slot: Option<Wait>,
    /// The messages the room takes before it looks at the slot again.
    owed: usize,
}

impl Parked {
    pub(crate) fn is_empty(&self) -> bool {
        self.updates.is_empty()
    }

    /// Whether the room waits for a slot now.
    pub(crate) fn wants_slot(&self) -> bool {
        !self.updates.is_empty() && self.owed == 0
    }

    /// The room took one message.
    pub(crate) fn took_message(&mut self) {
        self.owed = self.owed.saturating_sub(1);
    }

    /// Lets `messages` go first, so that a shutdown, a leave or a light edit never waits for
    /// more than one heavy apply.
    pub(crate) fn let_go_first(&mut self, messages: usize) {
        self.owed = messages;
    }

    /// The earliest deadline among the waiting updates.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.updates.iter().map(|update| update.deadline).min()
    }

    fn push(&mut self, update: PendingUpdate) {
        self.updates.push_back(update);
    }

    fn pop(&mut self) -> Option<PendingUpdate> {
        let update = self.updates.pop_front();
        self.forget_slot_when_empty();
        update
    }

    /// Drops what `conn` has waiting, with its turn and its frame permit.
    pub(crate) fn remove(&mut self, conn: Uuid) {
        self.updates.retain(|update| update.conn != conn);
        self.forget_slot_when_empty();
    }

    pub(crate) fn clear(&mut self) {
        self.updates.clear();
        self.forget_slot_when_empty();
    }

    /// Removes the updates whose time is over, and names their senders.
    fn take_expired(&mut self, now: Instant) -> Vec<Uuid> {
        let mut expired = Vec::new();
        self.updates.retain(|update| {
            let waits = update.deadline > now;
            if !waits {
                expired.push(update.conn);
            }
            waits
        });
        self.forget_slot_when_empty();
        expired
    }

    /// Takes the wait out while the room is busy; [`put_back`](Self::put_back) returns it.
    pub(crate) fn take_wait(&mut self) -> Option<Wait> {
        self.slot.take()
    }

    /// Keeps the wait again, unless nothing is parked any more.
    pub(crate) fn put_back(&mut self, wait: Option<Wait>) {
        self.slot = wait;
        self.forget_slot_when_empty();
    }

    fn forget_slot_when_empty(&mut self) {
        if self.updates.is_empty() {
            self.slot = None;
            self.owed = 0;
        }
    }

    /// Waits for a slot. Dropping this future keeps the place in the line.
    pub(crate) async fn slot(&mut self, slots: &Arc<Semaphore>) -> OwnedSemaphorePermit {
        let slot = poll_fn(|cx| {
            self.slot
                .get_or_insert_with(|| wait(Arc::clone(slots)))
                .as_mut()
                .poll(cx)
        })
        .await;
        self.slot = None;
        slot
    }
}

fn wait(slots: Arc<Semaphore>) -> Wait {
    Box::pin(async move {
        match slots.acquire_owned().await {
            Ok(slot) => slot,
            // Nothing closes the slots.
            Err(_) => std::future::pending().await,
        }
    })
}

impl Room {
    /// Keeps a heavy update that found no slot, unless it has waited its time already.
    pub(crate) fn park(&mut self, update: PendingUpdate) {
        if update.deadline <= Instant::now() {
            self.reject(update.conn, Close::plain(CLOSE_TRY_AGAIN_LATER));
        } else {
            self.parked.push(update);
        }
    }

    /// Closes the senders of the updates that have waited their time.
    pub(crate) fn expire_parked(&mut self) {
        let expired = self.parked.take_expired(Instant::now());
        self.close_conns(expired, Close::plain(CLOSE_TRY_AGAIN_LATER));
    }

    /// Runs the first waiting update with `slot`, from the start: the document and the sender's
    /// access may have changed. One whose sender is on the way out is dropped.
    pub(crate) async fn run_parked(&mut self, slot: OwnedSemaphorePermit) -> Flow {
        while let Some(update) = self.parked.pop() {
            if update.deadline <= Instant::now() {
                self.reject(update.conn, Close::plain(CLOSE_TRY_AGAIN_LATER));
                continue;
            }
            // Its socket has queued its close or ended, and its leave is still on the way.
            let leaving = self
                .members
                .get(&update.conn)
                .is_none_or(|member| member.outbox.is_closed());
            if !leaving {
                return self.on_update(update, Some(slot)).await;
            }
        }
        Flow::Continue
    }
}
