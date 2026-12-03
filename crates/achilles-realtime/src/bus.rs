//! In-process publish/subscribe bus for user events and presence transitions (behaviour 28).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::broadcast;
use uuid::Uuid;

use crate::protocol::{Event, PresenceStatus};

/// Addressable fan-out topic on [`RealtimeBus`].
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Topic {
    User { org_id: Uuid, user_id: Uuid },
    Presence { user_id: Uuid },
}

/// Message published over [`RealtimeBus`].
#[derive(Clone, Debug, PartialEq)]
pub enum BusMessage {
    Event(Event),
    Presence {
        user_id: Uuid,
        status: PresenceStatus,
    },
    Resync,
}

/// Returned by [`BusSubscription::recv`] when slow consumption dropped buffered messages.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lagged;

/// Publish/subscribe interface between the gateway and socket tasks.
pub trait RealtimeBus: Send + Sync {
    /// Synchronous, non-blocking publish to `topic`. Publishing with no subscribers is a no-op.
    fn publish(&self, topic: &Topic, message: BusMessage);

    /// Subscribes to `topic`, creating the underlying channel if needed.
    fn subscribe(&self, topic: &Topic) -> BusSubscription;
}

/// Subscription handle to one [`Topic`]. Dropping the last subscription removes the topic.
pub struct BusSubscription {
    topic: Topic,
    rx: Option<broadcast::Receiver<BusMessage>>,
    topics: Arc<Mutex<HashMap<Topic, broadcast::Sender<BusMessage>>>>,
}

impl BusSubscription {
    /// Receives the next message, reporting [`Lagged`] if messages were missed or `None` if closed.
    pub async fn recv(&mut self) -> Option<Result<BusMessage, Lagged>> {
        let rx = self.rx.as_mut()?;
        match rx.recv().await {
            Ok(msg) => Some(Ok(msg)),
            Err(broadcast::error::RecvError::Lagged(_)) => Some(Err(Lagged)),
            Err(broadcast::error::RecvError::Closed) => None,
        }
    }
}

impl Drop for BusSubscription {
    fn drop(&mut self) {
        // Drop the receiver before taking the map lock so receiver_count() reflects its removal.
        drop(self.rx.take());
        let mut map = lock_topics(&self.topics);
        if map
            .get(&self.topic)
            .is_some_and(|tx| tx.receiver_count() == 0)
        {
            map.remove(&self.topic);
        }
    }
}

/// [`RealtimeBus`] implementation backed by per-topic `tokio::sync::broadcast` channels.
pub struct BroadcastBus {
    capacity: usize,
    topics: Arc<Mutex<HashMap<Topic, broadcast::Sender<BusMessage>>>>,
}

impl BroadcastBus {
    /// Creates a bus whose per-topic channels hold up to `capacity` messages.
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            topics: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Returns the number of topics that currently have at least one active subscription.
    #[must_use]
    pub fn topic_count(&self) -> usize {
        lock_topics(&self.topics).len()
    }
}

impl RealtimeBus for BroadcastBus {
    fn publish(&self, topic: &Topic, message: BusMessage) {
        let map = lock_topics(&self.topics);
        if let Some(tx) = map.get(topic) {
            let _ = tx.send(message);
        }
    }

    fn subscribe(&self, topic: &Topic) -> BusSubscription {
        let mut map = lock_topics(&self.topics);
        let rx = match map.get(topic) {
            Some(tx) => tx.subscribe(),
            None => {
                let (tx, rx) = broadcast::channel(self.capacity);
                map.insert(topic.clone(), tx);
                rx
            }
        };
        BusSubscription {
            topic: topic.clone(),
            rx: Some(rx),
            topics: Arc::clone(&self.topics),
        }
    }
}

fn lock_topics(
    topics: &Mutex<HashMap<Topic, broadcast::Sender<BusMessage>>>,
) -> MutexGuard<'_, HashMap<Topic, broadcast::Sender<BusMessage>>> {
    match topics.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[tokio::test]
    async fn publish_without_subscribers_is_a_noop_and_creates_nothing() {
        let bus = BroadcastBus::new(4);
        let topic = Topic::Presence {
            user_id: Uuid::now_v7(),
        };
        bus.publish(
            &topic,
            BusMessage::Presence {
                user_id: Uuid::now_v7(),
                status: PresenceStatus::Online,
            },
        );
        assert_eq!(bus.topic_count(), 0);
    }

    #[tokio::test]
    async fn slow_subscriber_receives_lagged_then_later_messages() {
        let bus = BroadcastBus::new(2);
        let user_id = Uuid::now_v7();
        let topic = Topic::Presence { user_id };
        let mut sub = bus.subscribe(&topic);
        for status in [
            PresenceStatus::Online,
            PresenceStatus::Offline,
            PresenceStatus::Online,
        ] {
            bus.publish(&topic, BusMessage::Presence { user_id, status });
        }
        assert_eq!(sub.recv().await.unwrap(), Err(Lagged));
        assert!(sub.recv().await.unwrap().is_ok());
    }
}
