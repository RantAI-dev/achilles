//! Sessions whose document revalidation check is in flight or waiting for a free slot.

use std::collections::{HashSet, VecDeque};

use uuid::Uuid;

// Bounds concurrent dependency checks so one sweep cannot fan out without limit.
pub(super) const MAX_CONCURRENT_CHECKS: usize = 16;

/// FIFO queue of sessions awaiting a revalidation check.
///
/// A session sits in at most one place: in flight, queued, or neither. Ticks offer their
/// sessions again and again, so duplicates are dropped here instead of at every call site.
#[derive(Default)]
pub(super) struct PendingChecks {
    in_flight: HashSet<Uuid>,
    queued: HashSet<Uuid>,
    queue: VecDeque<Uuid>,
}

impl PendingChecks {
    /// Queues every session that is neither in flight nor already queued, in iteration order.
    pub(super) fn offer(&mut self, session_ids: impl IntoIterator<Item = Uuid>) {
        for session_id in session_ids {
            if self.in_flight.contains(&session_id) || self.queued.contains(&session_id) {
                continue;
            }
            self.queued.insert(session_id);
            self.queue.push_back(session_id);
        }
    }

    /// Moves the oldest queued session to in flight, if a concurrency slot is free.
    pub(super) fn start_next(&mut self) -> Option<Uuid> {
        if self.in_flight.len() >= MAX_CONCURRENT_CHECKS {
            return None;
        }
        let session_id = self.queue.pop_front()?;
        self.queued.remove(&session_id);
        self.in_flight.insert(session_id);
        Some(session_id)
    }

    /// Frees the in-flight slot of a session whose check result was applied (or lost to a
    /// panic), so a later tick may queue it again.
    pub(super) fn finish(&mut self, session_id: Uuid) {
        self.in_flight.remove(&session_id);
    }

    #[cfg(test)]
    fn queued_len(&self) -> usize {
        self.queue.len()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn session_is_not_queued_twice() {
        let a = Uuid::now_v7();
        let b = Uuid::now_v7();
        let mut pending = PendingChecks::default();

        // Duplicates within one offer and across ticks are dropped.
        pending.offer([a, a, b]);
        pending.offer([a, b, a]);
        assert_eq!(pending.queued_len(), 2);

        // FIFO order is preserved.
        assert_eq!(pending.start_next(), Some(a));
        assert_eq!(pending.start_next(), Some(b));

        // A session in flight is not queued again until its result is applied.
        pending.offer([a, b]);
        assert_eq!(pending.queued_len(), 0);
        pending.finish(a);
        pending.offer([a]);
        assert_eq!(pending.queued_len(), 1);
    }

    #[test]
    fn more_than_16_sessions_all_get_checked() {
        let mut pending = PendingChecks::default();
        let sessions: Vec<Uuid> = (0..24).map(|_| Uuid::now_v7()).collect();
        pending.offer(sessions.iter().copied());

        let mut started: Vec<Uuid> = Vec::new();
        // Fill every slot; the rest stay queued.
        while let Some(session_id) = pending.start_next() {
            started.push(session_id);
        }
        assert_eq!(started.len(), 16);
        assert_eq!(pending.start_next(), None);

        // Each finished check frees a slot for the next queued session, until all have run.
        let mut running: VecDeque<Uuid> = started.iter().copied().collect();
        while let Some(finished) = running.pop_front() {
            pending.finish(finished);
            if let Some(session_id) = pending.start_next() {
                started.push(session_id);
                running.push_back(session_id);
            }
        }
        assert_eq!(
            started.iter().copied().collect::<HashSet<_>>(),
            sessions.iter().copied().collect::<HashSet<_>>()
        );
        let unique: HashSet<Uuid> = started.iter().copied().collect();
        assert_eq!(started.len(), 24);
        assert_eq!(unique.len(), 24);
    }
}
