//! The limits on applying updates. Each person has one lane: one update of theirs applies at a
//! time, over all their documents. A heavy update also needs one of the server's slots, which the
//! room takes (`room/parked.rs`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

use crate::manager::lock;
use crate::transport::BoxFuture;

/// The counted cost past which an apply needs a slot. An ordinary edit stays far below it.
pub(crate) const HEAVY: u64 = 1 << 20;
/// How long an update waits for its lane and its slot. Below the idle timeout, so no socket that
/// stops reading while it waits is closed as idle.
pub(crate) const MAX_WAIT: Duration = Duration::from_secs(30);

type Entries = Mutex<HashMap<Uuid, Weak<Entry>>>;

struct Entry {
    user: Uuid,
    turn: Arc<Semaphore>,
    entries: Arc<Entries>,
}

impl Drop for Entry {
    fn drop(&mut self) {
        let mut entries = lock(&self.entries);
        // A socket that came meanwhile has put a new entry in this one's place.
        if entries
            .get(&self.user)
            .is_some_and(|entry| entry.strong_count() == 0)
        {
            entries.remove(&self.user);
        }
    }
}

/// The lanes of everybody who has a document socket or an update on its way.
#[derive(Default)]
pub(crate) struct Lanes {
    entries: Arc<Entries>,
}

impl Lanes {
    /// The lane of `user`: the same one for every holder, until the last is gone.
    pub(crate) fn of(&self, user: Uuid) -> Lane {
        let mut entries = lock(&self.entries);
        if let Some(entry) = entries.get(&user).and_then(Weak::upgrade) {
            return Lane(entry);
        }
        let entry = Arc::new(Entry {
            user,
            turn: Arc::new(Semaphore::new(1)),
            entries: Arc::clone(&self.entries),
        });
        entries.insert(user, Arc::downgrade(&entry));
        Lane(entry)
    }

    #[cfg(feature = "test-support")]
    pub(crate) fn len(&self) -> usize {
        lock(&self.entries).len()
    }
}

/// One person's lane.
pub(crate) struct Lane(Arc<Entry>);

impl Lane {
    /// Waits for the person's turn. Turns are given in the order they were asked for, and the
    /// future keeps its place for as long as it lives.
    pub(crate) fn turn(&self) -> BoxFuture<'static, Turn> {
        let entry = Arc::clone(&self.0);
        Box::pin(async move {
            match Arc::clone(&entry.turn).acquire_owned().await {
                Ok(permit) => Turn {
                    _permit: permit,
                    _entry: entry,
                },
                // Nothing closes a lane.
                Err(_) => std::future::pending().await,
            }
        })
    }
}

/// The person's turn, given back when it drops. It keeps the lane for as long.
pub(crate) struct Turn {
    // Dropped in this order: the permit is back before the lane can go.
    _permit: OwnedSemaphorePermit,
    _entry: Arc<Entry>,
}

#[cfg(test)]
mod tests {
    use std::task::{Context, Waker};

    use super::*;

    fn kept(lanes: &Lanes) -> usize {
        lock(&lanes.entries).len()
    }

    fn ready(turn: &mut BoxFuture<'static, Turn>) -> Option<Turn> {
        match turn.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            std::task::Poll::Ready(turn) => Some(turn),
            std::task::Poll::Pending => None,
        }
    }

    #[test]
    fn a_lane_is_kept_while_a_socket_or_a_turn_of_the_person_is_left() {
        let lanes = Lanes::default();
        let user = Uuid::now_v7();
        for socket_goes_first in [true, false] {
            let socket = lanes.of(user);
            let turn = ready(&mut socket.turn());
            assert!(turn.is_some(), "a free lane gives its turn at once");
            assert_eq!(kept(&lanes), 1);
            if socket_goes_first {
                drop(socket);
                assert_eq!(kept(&lanes), 1, "the turn keeps it");
                assert!(ready(&mut lanes.of(user).turn()).is_none(), "and holds it");
                drop(turn);
            } else {
                drop(turn);
                assert_eq!(kept(&lanes), 1, "the socket keeps it");
                drop(socket);
            }
            assert_eq!(kept(&lanes), 0);
        }
    }

    #[test]
    fn each_person_has_a_lane_of_their_own() {
        let lanes = Lanes::default();
        let (ada, ben) = (lanes.of(Uuid::now_v7()), lanes.of(Uuid::now_v7()));
        let first = ready(&mut ada.turn());
        assert!(first.is_some() && ready(&mut ben.turn()).is_some());
        assert!(ready(&mut ada.turn()).is_none());
        assert_eq!(kept(&lanes), 2);
    }
}
