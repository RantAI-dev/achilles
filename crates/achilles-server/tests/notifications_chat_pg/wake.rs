#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! W2-20: a committed chat row reaches the notification publisher through the dispatcher's wake,
//! not the consumer's fallback poll.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_message::{Fanout, RealtimeEvent, run_dispatcher};
use achilles_notify::{
    NotificationEvent, NotificationPublisher, NotificationRegistry, run_consumer_every,
};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use super::support::Fixture;

struct NoFanout;

impl Fanout for NoFanout {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, _event: RealtimeEvent) {}
}

#[derive(Default, Clone)]
struct Frames(Arc<Mutex<Vec<(Uuid, String)>>>);

impl NotificationPublisher for Frames {
    fn publish_to_user(&self, _org_id: Uuid, user_id: Uuid, event: NotificationEvent) {
        self.0.lock().unwrap().push((user_id, event.event_type));
    }
}

#[tokio::test]
async fn a_dm_notification_is_published_on_the_dispatcher_wake_not_the_fallback_poll() {
    let fx = Fixture::new("Wake Org", &["Alice", "Bob"]).await;
    let (alice, bob) = (fx.users[0], fx.users[1]);
    let dm = fx.dm(alice, bob).await;

    let frames = Frames::default();
    let registry = Arc::new(
        NotificationRegistry::new()
            .register(fx.source.clone())
            .unwrap(),
    );
    let consumer_wake = Arc::new(Notify::new());
    let (stop, shutdown) = watch::channel(false);
    let dispatcher = tokio::spawn(run_dispatcher(
        fx.pool().clone(),
        Arc::clone(&fx.wake),
        Arc::clone(&consumer_wake),
        Arc::new(NoFanout),
        shutdown.clone(),
    ));
    // A minute-long fallback poll: only a wake can publish within the deadline below.
    let consumer = tokio::spawn(run_consumer_every(
        fx.pool().clone(),
        registry,
        Arc::new(frames.clone()),
        consumer_wake,
        Duration::from_secs(60),
        shutdown,
    ));
    // Both loops make one pass when they start; the send comes after it, so that pass cannot see it.
    tokio::time::sleep(Duration::from_millis(500)).await;

    fx.send(alice, dm, "wake up").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let got = frames
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|(user, kind)| *user == bob && kind == "notification.created");
        if got {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no notification.created for the DM within 5 s"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    stop.send(true).unwrap();
    dispatcher.await.unwrap();
    consumer.await.unwrap();
    fx.db.finish().await;
}
