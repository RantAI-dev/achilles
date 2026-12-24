//! The end of the engine thread: every room closes, and the shell gets a limited time to hear it.

use std::time::Duration;

use crabkit_proto as pb;
use tokio::time::{Instant, timeout_at};

use super::Host;

impl Host {
    /// Closes every room with the reason "server shutdown" and gives the shell at most the
    /// configured time to take what that makes. The time is one limit for everything that waits:
    /// for all rooms together, and for the last messages after them.
    pub(super) async fn shut_down(&mut self) {
        #[cfg(test)]
        if self.faults.engine_left_borrowed {
            return;
        }
        let deadline = Instant::now() + self.drain;
        let mut rooms = self.engine.borrow().room_names().into_iter();
        // One room at a time while there is time, so that the events of the next one still fit.
        for room in rooms.by_ref() {
            self.close_rooms(&[room]);
            if !self.next_room_fits(deadline).await {
                break;
            }
        }
        // The time is up: the rest closes in one go, and events that do not fit count as lost.
        if !rooms.as_slice().is_empty() {
            self.close_rooms(rooms.as_slice());
        }
        // Each session task hands the last messages of its queue to its channel and ends. The
        // shell can still read them when this thread is gone.
        let sessions = self.sessions.clone();
        let handed_over = async move {
            while sessions.task_count() > 0 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        let _ = timeout_at(deadline, handed_over).await;
        self.pass_events();
    }

    /// Waits until the shell has taken enough events for those of another room. `false` when the
    /// time is up.
    async fn next_room_fits(&mut self, deadline: Instant) -> bool {
        while Instant::now() < deadline {
            if !self.events.pauses_commands() {
                return true;
            }
            let _ = timeout_at(deadline, self.events.freed()).await;
            self.pass_events();
        }
        false
    }

    /// Closes these rooms and hands their events on.
    fn close_rooms(&mut self, rooms: &[String]) {
        {
            let mut engine = self.engine.borrow_mut();
            for room in rooms {
                engine.close_room(room, pb::DisconnectReason::ServerShutdown);
            }
            engine.process(std::time::Instant::now());
        }
        #[cfg(test)]
        {
            self.faults.closings += 1;
        }
        self.pass_events();
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use tokio::task::LocalSet;

    use super::*;
    use crate::HostEvent;
    use crate::events;
    use crate::tests::quiet_config;

    const ROOMS: usize = 200;

    /// Shuts an engine with many rooms down while nobody reads its events. Returns how often it
    /// closed rooms, how long it waited, and what the shell reads afterwards.
    async fn shut_down_unread(drain: Duration) -> (usize, Duration, Vec<HostEvent>) {
        let mut config = quiet_config();
        config.limits.shutdown_drain = drain;
        let (sink, mut events) = events::channel(64, 1 << 20);
        let mut host = Host::open(config, sink).unwrap();
        for number in 0..ROOMS {
            let request = pb::CreateRoomRequest {
                name: format!("standup-{number}"),
                ..Default::default()
            };
            let mut engine = host.engine.borrow_mut();
            engine.create_room(&request, std::time::Instant::now());
            engine.events.clear();
        }

        let asked = Instant::now();
        host.shut_down().await;
        let took = asked.elapsed();
        assert!(host.engine.borrow().room_names().is_empty());
        let closings = host.faults.closings;
        drop(host);
        let mut read = Vec::new();
        while let Some(event) = events.recv().await {
            read.push(event);
        }
        (closings, took, read)
    }

    /// Each room makes two events and commands pause at 32 of 64, so 16 rooms close one by one.
    /// Then the shutdown waits its time, once for all, and the other 184 close together.
    #[tokio::test(start_paused = true)]
    async fn the_time_of_a_shutdown_is_one_limit_for_all_rooms() {
        let time = Duration::from_secs(5);
        let (closings, took, read) = LocalSet::new().run_until(shut_down_unread(time)).await;
        assert_eq!(closings, 17);
        assert!(took >= time, "{took:?}");
        assert!(took < time + Duration::from_millis(100), "{took:?}");
        assert_eq!(read.len(), 65);
        let lost = u64::try_from(2 * ROOMS - 64).unwrap();
        assert_eq!(read.last(), Some(&HostEvent::Lost { count: lost }));
    }

    #[tokio::test(start_paused = true)]
    async fn a_shutdown_without_time_closes_the_rooms_all_the_same() {
        let (closings, took, _) = LocalSet::new()
            .run_until(shut_down_unread(Duration::ZERO))
            .await;
        assert_eq!(closings, 2);
        assert!(took < Duration::from_millis(100), "{took:?}");
    }
}
