//! Per-user online/offline presence tracking with a disconnect grace period (behaviour 26).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::runtime::Handle;
use uuid::Uuid;

use crate::bus::{BusMessage, RealtimeBus, Topic};
use crate::protocol::PresenceStatus;

#[derive(Default)]
struct UserPresence {
    ready_count: usize,
    in_grace: bool,
    generation: u64,
}

/// Tracks each user's ready socket count and offline grace timer.
///
/// Lock order: whenever both the presence map and the bus map are locked, the presence map lock is
/// always acquired first (while calling `bus.publish`).
#[derive(Default)]
pub struct PresenceTracker {
    users: Mutex<HashMap<Uuid, UserPresence>>,
}

impl PresenceTracker {
    /// Creates a new tracker with all users offline.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Current presence status of `user_id` (`Online` when ready sockets > 0 or in grace).
    #[must_use]
    pub fn status(&self, user_id: Uuid) -> PresenceStatus {
        let users = self.lock();
        if users
            .get(&user_id)
            .is_some_and(|p| p.ready_count > 0 || p.in_grace)
        {
            PresenceStatus::Online
        } else {
            PresenceStatus::Offline
        }
    }

    /// Marks one socket ready for `user_id`. Publishes `Online` on 0 -> 1 unless still in grace.
    pub fn socket_ready(&self, user_id: Uuid, bus: &dyn RealtimeBus) {
        let mut users = self.lock();
        let entry = users.entry(user_id).or_default();
        let was_online = entry.ready_count > 0 || entry.in_grace;
        entry.ready_count += 1;
        entry.in_grace = false;
        entry.generation = entry.generation.wrapping_add(1);
        if !was_online {
            bus.publish(
                &Topic::Presence { user_id },
                BusMessage::Presence {
                    user_id,
                    status: PresenceStatus::Online,
                },
            );
        }
    }

    /// Marks one ready socket closed for `user_id`, starting the offline grace when count hits 0.
    pub fn socket_closed(
        self: &Arc<Self>,
        user_id: Uuid,
        grace: Duration,
        bus: Arc<dyn RealtimeBus>,
    ) {
        let mut users = self.lock();
        let Some(entry) = users.get_mut(&user_id) else {
            return;
        };
        entry.ready_count = entry.ready_count.saturating_sub(1);
        if entry.ready_count > 0 {
            return;
        }
        entry.generation = entry.generation.wrapping_add(1);
        if grace.is_zero() {
            users.remove(&user_id);
            bus.publish(
                &Topic::Presence { user_id },
                BusMessage::Presence {
                    user_id,
                    status: PresenceStatus::Offline,
                },
            );
            return;
        }
        entry.in_grace = true;
        let expected_gen = entry.generation;
        if let Ok(handle) = Handle::try_current() {
            let tracker = Arc::clone(self);
            handle.spawn(async move {
                tokio::time::sleep(grace).await;
                tracker.finish_grace(user_id, expected_gen, &*bus);
            });
        }
    }

    fn finish_grace(&self, user_id: Uuid, expected_gen: u64, bus: &dyn RealtimeBus) {
        let mut users = self.lock();
        let should_offline = users.get(&user_id).is_some_and(|entry| {
            entry.ready_count == 0 && entry.in_grace && entry.generation == expected_gen
        });
        if should_offline {
            users.remove(&user_id);
            bus.publish(
                &Topic::Presence { user_id },
                BusMessage::Presence {
                    user_id,
                    status: PresenceStatus::Offline,
                },
            );
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Uuid, UserPresence>> {
        match self.users.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::bus::BroadcastBus;

    #[tokio::test]
    async fn zero_grace_publishes_offline_immediately() {
        let tracker = Arc::new(PresenceTracker::new());
        let bus: Arc<dyn RealtimeBus> = Arc::new(BroadcastBus::new(8));
        let user_id = Uuid::now_v7();
        let mut sub = bus.subscribe(&Topic::Presence { user_id });

        tracker.socket_ready(user_id, &*bus);
        assert_eq!(tracker.status(user_id), PresenceStatus::Online);
        assert!(matches!(
            sub.recv().await.unwrap().unwrap(),
            BusMessage::Presence {
                status: PresenceStatus::Online,
                ..
            }
        ));

        tracker.socket_closed(user_id, Duration::ZERO, Arc::clone(&bus));
        assert_eq!(tracker.status(user_id), PresenceStatus::Offline);
        assert!(matches!(
            sub.recv().await.unwrap().unwrap(),
            BusMessage::Presence {
                status: PresenceStatus::Offline,
                ..
            }
        ));
    }
}
