//! The heavy updates of a room that wait for one of the server's slots. The room goes on with
//! everything else meanwhile, and runs them in the order they came, one for each slot it gets.

use std::collections::VecDeque;
use std::future::poll_fn;
use std::sync::Arc;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;
use uuid::Uuid;

use super::{Flow, PendingUpdate, Room};
use crate::lanes::HEAVY;
use crate::protocol::{CLOSE_TRY_AGAIN_LATER, Close};
use crate::transport::BoxFuture;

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
    /// The wait for a slot: the room's place in the line for them. It lives as long as something
    /// waits here, and no task holds it, so dropping it gives the place up.
    slot: Option<BoxFuture<'static, OwnedSemaphorePermit>>,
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

fn wait(slots: Arc<Semaphore>) -> BoxFuture<'static, OwnedSemaphorePermit> {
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
        let now = Instant::now();
        let expired = self
            .parked
            .updates
            .iter()
            .filter(|update| update.deadline <= now)
            .map(|update| update.conn)
            .collect();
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
