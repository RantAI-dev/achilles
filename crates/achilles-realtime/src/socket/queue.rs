//! Per-socket bounded outbound queue for bus frames (behaviour 29).

use std::collections::{HashSet, VecDeque};
use std::sync::{Mutex, MutexGuard};

use tokio::sync::Notify;
use tokio::sync::futures::Notified;
use uuid::Uuid;

use crate::protocol::{Event, PresenceStatus, ServerFrame};

#[derive(Debug)]
pub(crate) enum QueuedFrame {
    Event(Event),
    PresenceChanged {
        user_id: Uuid,
        status: PresenceStatus,
    },
}

struct QueueState {
    frames: VecDeque<QueuedFrame>,
    resync: bool,
    closed: bool,
}

/// Bounded outbound queue with resync coalescing and selective presence purging.
pub(crate) struct OutboundQueue {
    capacity: usize,
    state: Mutex<QueueState>,
    notify: Notify,
}

impl OutboundQueue {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            state: Mutex::new(QueueState {
                frames: VecDeque::with_capacity(capacity.min(128)),
                resync: false,
                closed: false,
            }),
            notify: Notify::new(),
        }
    }

    pub(crate) fn push(&self, frame: QueuedFrame) {
        {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            if self.capacity == 0 || state.frames.len() >= self.capacity {
                state.frames.clear();
                state.resync = true;
            } else {
                state.frames.push_back(frame);
            }
        }
        self.notify.notify_one();
    }

    pub(crate) fn trigger_resync(&self) {
        {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            state.frames.clear();
            state.resync = true;
        }
        self.notify.notify_one();
    }

    pub(crate) fn purge_all_presence(&self) {
        let mut state = self.lock();
        state
            .frames
            .retain(|f| !matches!(f, QueuedFrame::PresenceChanged { .. }));
    }

    pub(crate) fn purge_presence_except(&self, keep: &HashSet<Uuid>) {
        let mut state = self.lock();
        state.frames.retain(|f| {
            !matches!(
                f,
                QueuedFrame::PresenceChanged { user_id, .. } if !keep.contains(user_id)
            )
        });
    }

    pub(crate) fn clear_and_close(&self) {
        {
            let mut state = self.lock();
            state.frames.clear();
            state.resync = false;
            state.closed = true;
        }
        self.notify.notify_one();
    }

    pub(crate) fn has_pending(&self) -> bool {
        let state = self.lock();
        !state.closed && (state.resync || !state.frames.is_empty())
    }

    pub(crate) fn pop(&self) -> Option<ServerFrame> {
        let mut state = self.lock();
        if state.closed {
            return None;
        }
        if state.resync {
            state.resync = false;
            return Some(ServerFrame::Resync);
        }
        match state.frames.pop_front()? {
            QueuedFrame::Event(event) => Some(ServerFrame::Event { event }),
            QueuedFrame::PresenceChanged { user_id, status } => {
                Some(ServerFrame::PresenceChanged { user_id, status })
            }
        }
    }

    pub(crate) fn notified(&self) -> Notified<'_> {
        self.notify.notified()
    }

    fn lock(&self) -> MutexGuard<'_, QueueState> {
        match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::SystemTime;

    use serde_json::json;

    use super::*;

    fn ev(n: u64) -> QueuedFrame {
        QueuedFrame::Event(Event {
            id: Uuid::now_v7(),
            event_type: "msg.created".to_owned(),
            occurred_at: SystemTime::now(),
            tenant_id: Uuid::now_v7(),
            data: json!({ "n": n }),
        })
    }

    #[test]
    fn overflow_discards_queue_and_emits_resync_before_later_frames() {
        let q = OutboundQueue::new(2);
        q.push(ev(1));
        q.push(ev(2));
        q.push(ev(3)); // overflows: discards 1, 2, 3 and sets resync
        q.push(ev(4));

        assert_eq!(q.pop(), Some(ServerFrame::Resync));
        assert!(matches!(q.pop(), Some(ServerFrame::Event { .. })));
        assert_eq!(q.pop(), None);
    }

    #[test]
    fn purge_methods_drop_only_targeted_presence_frames() {
        let q = OutboundQueue::new(8);
        let a = Uuid::now_v7();
        let b = Uuid::now_v7();
        q.push(QueuedFrame::PresenceChanged {
            user_id: a,
            status: PresenceStatus::Online,
        });
        q.push(ev(1));
        q.push(QueuedFrame::PresenceChanged {
            user_id: b,
            status: PresenceStatus::Offline,
        });

        q.purge_presence_except(&HashSet::from([b]));
        assert!(matches!(q.pop(), Some(ServerFrame::Event { .. })));
        assert_eq!(
            q.pop(),
            Some(ServerFrame::PresenceChanged {
                user_id: b,
                status: PresenceStatus::Offline
            })
        );

        q.push(QueuedFrame::PresenceChanged {
            user_id: b,
            status: PresenceStatus::Online,
        });
        q.push(ev(2));
        q.purge_all_presence();
        assert!(matches!(q.pop(), Some(ServerFrame::Event { .. })));
        assert_eq!(q.pop(), None);
    }
}
