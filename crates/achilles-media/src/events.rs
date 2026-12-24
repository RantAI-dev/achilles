//! What the engine reports to the shell, and what happens when the shell does not keep up.
//!
//! After every command and on every tick the host moves the engine's events into a channel with a
//! limit on items and on bytes.
//!
//! **When the channel is half full, the host stops taking commands.** Commands make most events
//! (a join, a deleted room), and a command can wait: its caller gets `Busy` after a fixed time and
//! tries again. Media, timers and open connections go on. The events they make (somebody's
//! connection times out, an empty room closes) go into the other half.
//!
//! **When the channel is full, an event is dropped and counted.** The shell then gets
//! [`HostEvent::Lost`] with the count, in the place where the events are missing, before
//! anything newer. It knows that its picture is stale and compares it with the lists of rooms and
//! participants. Commands stay paused until that notice is through.
//!
//! **When the engine thread ends** and a notice is still owed, the count goes past the channel to
//! its receiver, which gives it as the last event. A stream that ends without it is complete.
//!
//! Rejected: waiting for the shell on the engine thread, which would stop media for everybody.
//! Rejected: a list on the engine thread that grows while the shell is away, because memory must
//! have a limit in every case. Rejected: dropping at once without a pause, because a lost
//! `room_finished` leaves a meeting open in the product, and that is worse than a short pause of
//! commands. Rejected: a place in the channel kept for the last notice, because the count belongs
//! where the events are missing and is final only when the thread ends.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use crabkit_proto as pb;
use crabkit_proto::Message as _;
use crabkit_rtc::ServiceEvent;

use crate::budget;

/// One report of the engine.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum HostEvent {
    /// A webhook to deliver, such as `participant_joined` or `room_finished`.
    Webhook(Box<pb::WebhookEvent>),
    /// Name, metadata or rights of a participant changed, so its token is out of date.
    ClaimsChanged { room: String, identity: String },
    /// The room is gone from the engine.
    RoomClosed { room: String },
    /// This many events are missing here, because the shell did not take them in time.
    Lost { count: u64 },
}

/// What a `Lost` notice counts as, so that it always fits once anything has been read.
const LOST_SIZE: usize = 16;

impl HostEvent {
    /// The report for the shell, or `None` for what only a cluster, agents or egress would use.
    fn from_engine(event: ServiceEvent) -> Option<Self> {
        match event {
            ServiceEvent::Webhook(webhook) => Some(Self::Webhook(Box::new(webhook))),
            ServiceEvent::ClaimsChanged { room, identity } => {
                Some(Self::ClaimsChanged { room, identity })
            }
            ServiceEvent::RoomClosed(room) => Some(Self::RoomClosed { room }),
            ServiceEvent::RoomUpsert(_)
            | ServiceEvent::ParticipantUpsert(..)
            | ServiceEvent::ParticipantGone { .. }
            | ServiceEvent::RoomEvicted(_)
            | ServiceEvent::LaunchAgents(_)
            | ServiceEvent::TerminateJobs(_)
            | ServiceEvent::StartEgress(_)
            | ServiceEvent::LinkClose(_) => None,
        }
    }

    /// About how many bytes the event holds.
    fn size(&self) -> usize {
        match self {
            Self::Webhook(webhook) => webhook.encoded_len(),
            Self::ClaimsChanged { room, identity } => room.len() + identity.len(),
            Self::RoomClosed { room } => room.len(),
            Self::Lost { .. } => LOST_SIZE,
        }
    }
}

/// A channel for at most `max_items` events of at most `max_bytes` together.
pub(crate) fn channel(max_items: usize, max_bytes: usize) -> (EventSink, EventReceiver) {
    let (tx, rx) = budget::channel(max_items, max_bytes);
    let untold = Arc::new(AtomicU64::new(0));
    let sink = EventSink {
        tx,
        untold: untold.clone(),
        lost: 0,
        lost_total: 0,
    };
    (sink, EventReceiver { rx, untold })
}

/// The shell's end of the event channel.
pub struct EventReceiver {
    rx: budget::Receiver<HostEvent>,
    /// The count of the last `Lost`, left by the sink when it ended.
    untold: Arc<AtomicU64>,
}

impl EventReceiver {
    /// For tests that play the engine themselves and lose nothing.
    #[cfg(test)]
    pub(crate) fn new(rx: budget::Receiver<HostEvent>) -> Self {
        let untold = Arc::default();
        Self { rx, untold }
    }

    /// The next event, or `None` when the engine thread has ended and nothing is left. If events
    /// are missing at the end, the last one is a [`HostEvent::Lost`].
    pub async fn recv(&mut self) -> Option<HostEvent> {
        match self.rx.recv().await {
            Some(event) => Some(event),
            None => self.last_notice(),
        }
    }

    /// The next event if one waits.
    pub fn try_recv(&mut self) -> Option<HostEvent> {
        // Looked at before the channel: once the count is there, nothing more is sent, so an
        // empty channel then means that everything before the notice has been read.
        let ended = self.untold.load(Ordering::Acquire) > 0;
        match self.rx.try_recv() {
            None if ended => self.last_notice(),
            next => next,
        }
    }

    fn last_notice(&mut self) -> Option<HostEvent> {
        let count = self.untold.swap(0, Ordering::AcqRel);
        (count > 0).then_some(HostEvent::Lost { count })
    }
}

/// The engine thread's end of the event channel.
pub(crate) struct EventSink {
    tx: budget::Sender<HostEvent>,
    /// Where `lost` goes when the sink ends. See [`EventReceiver`].
    untold: Arc<AtomicU64>,
    /// Events dropped since the last `Lost` notice went through.
    lost: u64,
    /// All events ever dropped.
    lost_total: u64,
}

impl Drop for EventSink {
    /// The channel closes right after this, so the count is there before the receiver sees the
    /// end. It does not matter why the engine thread ends.
    fn drop(&mut self) {
        self.untold.store(self.lost, Ordering::Release);
    }
}

impl EventSink {
    /// Hands the engine's events on, in order.
    pub(crate) fn take(&mut self, events: impl IntoIterator<Item = ServiceEvent>) {
        self.tell_lost();
        for event in events.into_iter().filter_map(HostEvent::from_engine) {
            self.offer(event);
        }
    }

    fn offer(&mut self, event: HostEvent) {
        // Nothing may overtake the notice of what is missing before it.
        if self.lost > 0 && !self.tell_lost() {
            self.count_lost();
            return;
        }
        let size = event.size();
        if self.tx.try_send(size, || event) == Err(budget::Refused::Full) {
            self.count_lost();
        }
    }

    /// Sends the `Lost` notice if one is owed. `false` while it does not fit.
    fn tell_lost(&mut self) -> bool {
        if self.lost == 0 {
            return true;
        }
        let count = self.lost;
        match self.tx.try_send(LOST_SIZE, || HostEvent::Lost { count }) {
            Err(budget::Refused::Full) => false,
            // Sent, or nobody listens any more.
            Ok(()) | Err(budget::Refused::Closed) => {
                self.lost = 0;
                true
            }
        }
    }

    fn count_lost(&mut self) {
        self.lost += 1;
        self.lost_total += 1;
    }

    /// Whether commands wait: the channel is half full or a `Lost` notice is owed. Never when
    /// nobody listens, because then no event is kept at all.
    pub(crate) fn pauses_commands(&self) -> bool {
        if self.tx.is_closed() {
            return false;
        }
        self.lost > 0
            || self.tx.items() >= self.tx.max_items().div_ceil(2)
            || self.tx.bytes() >= self.tx.max_bytes().div_ceil(2)
    }

    /// Ends when the shell has taken an event since the last call.
    pub(crate) async fn freed(&self) {
        self.tx.freed().await;
    }

    pub(crate) fn lost_total(&self) -> u64 {
        self.lost_total
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use super::*;

    fn closed(room: &str) -> ServiceEvent {
        ServiceEvent::RoomClosed(room.to_owned())
    }

    fn room_closed(room: &str) -> Option<HostEvent> {
        Some(HostEvent::RoomClosed {
            room: room.to_owned(),
        })
    }

    #[test]
    fn events_arrive_in_order_and_the_cluster_ones_stay_here() {
        let (mut sink, mut events) = channel(8, 1 << 20);
        let webhook = pb::WebhookEvent {
            event: "room_finished".into(),
            ..Default::default()
        };
        sink.take([
            ServiceEvent::RoomUpsert(pb::Room::default()),
            ServiceEvent::Webhook(webhook.clone()),
            ServiceEvent::RoomEvicted("weekly-sync".into()),
            closed("weekly-sync"),
        ]);
        assert_eq!(
            events.try_recv(),
            Some(HostEvent::Webhook(Box::new(webhook)))
        );
        assert_eq!(events.try_recv(), room_closed("weekly-sync"));
        assert_eq!(events.try_recv(), None);
    }

    #[test]
    fn commands_pause_at_half_and_go_on_after_a_read() {
        let (mut sink, mut events) = channel(4, 1 << 20);
        sink.take([closed("a")]);
        assert!(!sink.pauses_commands());
        sink.take([closed("b")]);
        assert!(sink.pauses_commands(), "two of four wait");
        assert_eq!(events.try_recv(), room_closed("a"));
        assert!(!sink.pauses_commands());
    }

    #[test]
    fn commands_pause_at_half_of_the_bytes() {
        let (mut sink, _events) = channel(100, 20);
        sink.take([closed("0123456789")]);
        assert!(sink.pauses_commands(), "ten of twenty bytes wait");
    }

    #[test]
    fn a_full_channel_drops_counts_and_says_so_before_anything_newer() {
        let (mut sink, mut events) = channel(2, 1 << 20);
        sink.take([closed("a"), closed("b"), closed("c"), closed("d")]);
        assert_eq!(sink.lost_total(), 2);
        assert!(sink.pauses_commands());

        // One place is free: the notice takes it, and the event that came with it is counted too.
        assert_eq!(events.try_recv(), room_closed("a"));
        sink.take([closed("e")]);
        assert_eq!(sink.lost_total(), 3);
        assert_eq!(events.try_recv(), room_closed("b"));
        assert_eq!(events.try_recv(), Some(HostEvent::Lost { count: 2 }));
        assert_eq!(events.try_recv(), None);
        assert!(sink.pauses_commands(), "one more notice is owed");

        // The notice goes out on the next tick, without a new event.
        sink.take([]);
        assert_eq!(events.try_recv(), Some(HostEvent::Lost { count: 1 }));
        assert!(!sink.pauses_commands());
        sink.take([closed("f")]);
        assert_eq!(events.try_recv(), room_closed("f"));
    }

    /// The sink is dropped without a last call, as when the thread ends early.
    #[tokio::test]
    async fn what_is_missing_at_the_end_is_said_after_everything_else() {
        for waits in [true, false] {
            let (mut sink, mut events) = channel(2, 1 << 20);
            sink.take([closed("a"), closed("b"), closed("c"), closed("d")]);
            drop(sink);
            let expected = [
                room_closed("a"),
                room_closed("b"),
                Some(HostEvent::Lost { count: 2 }),
                None,
                None,
            ];
            for event in expected {
                let next = if waits {
                    events.recv().await
                } else {
                    events.try_recv()
                };
                assert_eq!(next, event, "waits: {waits}");
            }
        }
    }

    #[tokio::test]
    async fn a_loss_is_said_once_and_a_complete_stream_ends_without_it() {
        let (mut sink, mut events) = channel(2, 1 << 20);
        sink.take([closed("a"), closed("b"), closed("c")]);
        assert_eq!(events.try_recv(), room_closed("a"));
        assert_eq!(events.try_recv(), room_closed("b"));
        assert_eq!(events.try_recv(), None, "the engine still runs");
        sink.take([closed("d")]);
        drop(sink);
        assert_eq!(events.recv().await, Some(HostEvent::Lost { count: 1 }));
        assert_eq!(events.recv().await, room_closed("d"));
        assert_eq!(events.recv().await, None);
    }

    #[test]
    fn nothing_is_kept_and_nothing_pauses_when_nobody_listens() {
        let (mut sink, events) = channel(2, 1 << 20);
        drop(events);
        sink.take([closed("a"), closed("b"), closed("c")]);
        assert_eq!(sink.lost_total(), 0);
        assert!(!sink.pauses_commands());
    }
}
