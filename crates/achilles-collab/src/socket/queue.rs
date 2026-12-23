//! The updates a socket has read and not yet handed to its room: kept in order, and handed over
//! one at a time, each with the person's turn.

use std::collections::VecDeque;
use std::future::poll_fn;

use tokio::sync::OwnedSemaphorePermit;
use tokio::time::Instant;

use crate::lanes::{Lane, MAX_WAIT, Turn};
use crate::transport::BoxFuture;

/// The bytes of queued updates past which the socket stops reading until some have gone. It is
/// not closed: a client that was offline for a day sends exactly such a queue.
const MAX_BYTES: usize = 4 << 20;

struct Waiting {
    generation: i64,
    update: Vec<u8>,
    permit: OwnedSemaphorePermit,
}

/// One update on its way to the room.
pub(super) struct Handed {
    pub(super) generation: i64,
    pub(super) update: Vec<u8>,
    /// The frame permit of the socket.
    pub(super) permit: OwnedSemaphorePermit,
    /// When it stops waiting.
    pub(super) deadline: Instant,
}

pub(super) struct UpdateQueue {
    waiting: VecDeque<Waiting>,
    bytes: usize,
    lane: Lane,
    /// The wait for the turn, kept across the socket's loop: made anew, it would lose its place.
    turn: Option<BoxFuture<'static, Turn>>,
    /// When the front update stops waiting. It runs from when that update came to the front.
    deadline: Instant,
}

impl UpdateQueue {
    pub(super) fn new(lane: Lane) -> Self {
        Self {
            waiting: VecDeque::new(),
            bytes: 0,
            lane,
            turn: None,
            deadline: Instant::now(),
        }
    }

    pub(super) fn push(&mut self, generation: i64, update: Vec<u8>, permit: OwnedSemaphorePermit) {
        if self.waiting.is_empty() {
            self.deadline = Instant::now() + MAX_WAIT;
        }
        self.bytes += update.len();
        self.waiting.push_back(Waiting {
            generation,
            update,
            permit,
        });
    }

    pub(super) fn is_full(&self) -> bool {
        self.bytes >= MAX_BYTES
    }

    /// When the front update stops waiting, if there is one.
    pub(super) fn deadline(&self) -> Option<Instant> {
        (!self.waiting.is_empty()).then_some(self.deadline)
    }

    /// Waits for the person's turn. Dropping this future keeps the place in the line.
    pub(super) async fn turn(&mut self) -> Turn {
        let turn = poll_fn(|cx| {
            self.turn
                .get_or_insert_with(|| self.lane.turn())
                .as_mut()
                .poll(cx)
        })
        .await;
        self.turn = None;
        turn
    }

    /// Takes the front update, for which the turn came.
    pub(super) fn pop(&mut self) -> Option<Handed> {
        let waiting = self.waiting.pop_front()?;
        let deadline = self.deadline;
        self.bytes = self.bytes.saturating_sub(waiting.update.len());
        self.deadline = Instant::now() + MAX_WAIT;
        Some(Handed {
            generation: waiting.generation,
            update: waiting.update,
            permit: waiting.permit,
            deadline,
        })
    }
}
