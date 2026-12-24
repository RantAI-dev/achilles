//! Brings the waiting events to the API server.
//!
//! Every room with something to say has a task of its own, which sends the oldest event until it
//! is taken or given up, and only then the next one. So the order of a room holds, and a room
//! whose events are refused holds up no other one.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use crabkit_proto as pb;
use tokio::sync::{Notify, Semaphore, watch};

use super::WebhookLimits;
use super::queue::{Letter, Queue, Weight};
use crate::shell::json::{Style, ToJson};

/// The largest event that is sent whole. Our endpoint reads 256 KiB. Only somebody with hundreds
/// of tracks comes near it, and nobody there needs the list.
const WHOLE_EVENT: usize = 200 << 10;

const TOO_MANY: &str = "too many events wait for the API server";

/// What came back from one try.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Answer {
    /// The HTTP status, and the pause the other side asked for.
    Status(u16, Option<Duration>),
    /// No connection, or none that held.
    Nothing,
}

pub(super) type Sending = Pin<Box<dyn Future<Output = Answer> + Send>>;
type Post = Box<dyn Fn(Bytes) -> Sending + Send + Sync>;

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Taken,
    /// Another try may help.
    Later,
    /// The same event will never be taken.
    Never,
}

impl Verdict {
    /// Our endpoint answers 204 when it has the event, 400, 413 or 415 to one it cannot read, and
    /// 5xx while it has no keys or no database. It answers 401 when a signature does not fit,
    /// which also happens when the clocks differ or the key was just changed, and each try is
    /// signed anew. The proxy in front of it answers 403, 404 or 502 while the API server is
    /// being replaced. A redirect is a wrong setting that no further try repairs.
    fn on(answer: Answer) -> Self {
        match answer {
            Answer::Status(200..=299, _) => Self::Taken,
            Answer::Status(401 | 403 | 404 | 408 | 425 | 429 | 500..=599, _) | Answer::Nothing => {
                Self::Later
            }
            Answer::Status(..) => Self::Never,
        }
    }
}

pub(crate) struct Deliverer {
    queue: Mutex<Queue>,
    post: Post,
    limits: WebhookLimits,
    tries: Semaphore,
    /// `true` once the process is about to end.
    closing: watch::Sender<bool>,
    /// Told when nothing waits any more.
    quiet: Notify,
    /// Events that were never taken: dropped at a limit, refused or given up.
    lost: AtomicU64,
}

impl Deliverer {
    pub(super) fn new(post: Post, limits: WebhookLimits) -> Arc<Self> {
        Arc::new(Self {
            queue: Mutex::new(Queue::new(limits.clone())),
            post,
            tries: Semaphore::new(limits.tries_at_once),
            closing: watch::Sender::new(false),
            quiet: Notify::new(),
            lost: AtomicU64::new(0),
            limits,
        })
    }

    /// No call in the queue leaves it half changed, so a panic elsewhere spoils nothing.
    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn waiting(&self) -> usize {
        self.queue().len()
    }

    pub(crate) fn lost(&self) -> u64 {
        self.lost.load(Ordering::Relaxed)
    }

    /// Takes an event to deliver. It never waits: whoever calls it reads the engine's events, and
    /// the engine pauses its commands when nobody does.
    pub(crate) fn take(self: &Arc<Self>, event: &pb::WebhookEvent) {
        let room = event.room.as_ref().map_or("", |room| room.name.as_str());
        let pushed = self.queue().push(room, &event.event, written(event));
        if pushed.new_row {
            tokio::spawn(self.clone().carry(room.to_owned()));
        }
        for letter in pushed.dropped {
            self.count_lost(&letter, TOO_MANY);
        }
    }

    fn count_lost(&self, letter: &Letter, why: &str) {
        let lost = self.lost.fetch_add(1, Ordering::Relaxed) + 1;
        let (room, event) = (&letter.room, &letter.event);
        if letter.weight == Weight::End {
            tracing::error!(?room, event, why, lost, "the end of a room was not told");
        } else if lost.is_power_of_two() {
            // There can be thousands of them in a row. The count goes on.
            tracing::warn!(?room, event, why, lost, "an event was not told");
        }
    }

    /// Delivers what waits for `room` until nothing does.
    async fn carry(self: Arc<Self>, room: String) {
        loop {
            let first = self.queue().first(&room);
            let Some(letter) = first else { break };
            if let Some(why) = self.deliver(&letter).await {
                self.count_lost(&letter, why);
            }
            self.queue().done(&letter);
        }
        if self.waiting() == 0 {
            self.quiet.notify_waiters();
        }
    }

    /// Tries until the event is taken. Returns why it was given up.
    async fn deliver(&self, letter: &Letter) -> Option<&'static str> {
        let mut tries = 0;
        loop {
            let answer = self.try_once(letter).await;
            tries += 1;
            match Verdict::on(answer) {
                Verdict::Taken => {
                    if tries > 1 {
                        tracing::info!(room = ?letter.room, tries, "the API server took an event");
                    }
                    return None;
                }
                Verdict::Never => {
                    tracing::warn!(room = ?letter.room, event = letter.event, ?answer, "the API server refused an event");
                    return Some("the API server refused it");
                }
                Verdict::Later if letter.since.elapsed() >= self.limits.keep => {
                    return Some("the API server did not take it in time");
                }
                Verdict::Later => {}
            }
            if tries == 1 {
                tracing::warn!(room = ?letter.room, event = letter.event, ?answer, "an event has to be sent again");
            }
            self.pause(tries, answer).await;
            // It was dropped at a limit meanwhile. Had the last try got through, it would not be
            // lost, so it counts only now.
            if !self.queue().is_first(letter) {
                return Some(TOO_MANY);
            }
        }
    }

    async fn try_once(&self, letter: &Letter) -> Answer {
        // It is never closed, and without a permit the try would still be right.
        let _permit = self.tries.acquire().await;
        let sent = (self.post)(letter.body.clone());
        let answer = tokio::time::timeout(self.limits.try_time, sent).await;
        answer.unwrap_or(Answer::Nothing)
    }

    /// Waits before the next try. During a shutdown the wait is short, and one that is under way
    /// ends at once.
    async fn pause(&self, tries: u32, answer: Answer) {
        let mut closing = self.closing.subscribe();
        if *closing.borrow_and_update() {
            tokio::time::sleep(self.limits.last_pause).await;
            return;
        }
        let wait = pause_after(tries, answer, &self.limits);
        tokio::select! {
            () = tokio::time::sleep(wait) => {}
            _ = closing.changed() => {}
        }
    }

    /// The process is about to end: what waits is tried at once.
    pub(crate) fn close(&self) {
        self.closing.send_replace(true);
    }

    /// Ends when nothing waits any more.
    pub(crate) async fn emptied(&self) {
        loop {
            // Made before the look at the queue, so no notice falls in between.
            let quiet = self.quiet.notified();
            if self.waiting() == 0 {
                return;
            }
            quiet.await;
        }
    }

    pub(crate) fn time_to_close(&self) -> Duration {
        self.limits.shutdown
    }

    /// Says what the end of the process leaves behind.
    pub(crate) fn report_rest(&self) {
        let (events, ends) = {
            let queue = self.queue();
            (queue.len(), queue.ends())
        };
        if events > 0 {
            let what = "the process ends with events the API server has not taken";
            tracing::error!(events, ends_of_rooms = ends, "{what}");
        }
    }
}

fn pause_after(tries: u32, answer: Answer, limits: &WebhookLimits) -> Duration {
    let doubled = 1_u32
        .checked_shl(tries.saturating_sub(1))
        .unwrap_or(u32::MAX);
    let pause = limits.first_pause.saturating_mul(doubled);
    let asked = match answer {
        Answer::Status(_, Some(after)) => after.min(limits.longest_retry_after),
        _ => Duration::ZERO,
    };
    pause.min(limits.longest_pause).max(asked)
}

/// The event as it is sent.
fn written(event: &pb::WebhookEvent) -> Bytes {
    let write = |event: &pb::WebhookEvent| event.to_json(Style::Webhook).to_string();
    let mut body = write(event);
    if body.len() > WHOLE_EVENT {
        let mut event = event.clone();
        if let Some(participant) = &mut event.participant {
            participant.tracks.clear();
        }
        body = write(&event);
    }
    body.into()
}

#[cfg(test)]
mod tests {
    //! With a clock that jumps to the next thing that happens, and an API server that is a
    //! function.

    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
    #![allow(clippy::indexing_slicing, reason = "tests")]

    use tokio::time::Instant;

    use super::*;

    const OK: Answer = Answer::Status(204, None);

    /// One try: when, for which room, which event.
    type Try = (Duration, String, String);

    struct Receiver {
        deliverer: Arc<Deliverer>,
        tries: Arc<Mutex<Vec<Try>>>,
    }

    impl Receiver {
        /// `answer` gets the room and the number of tries of that room before this one. `None`
        /// stands for no answer at all.
        fn new(
            change: impl FnOnce(&mut WebhookLimits),
            answer: impl Fn(&str, usize) -> Option<Answer> + Send + Sync + 'static,
        ) -> Self {
            let mut limits = WebhookLimits::default();
            change(&mut limits);
            let tries: Arc<Mutex<Vec<Try>>> = Arc::default();
            let (start, seen) = (Instant::now(), tries.clone());
            let post = move |body: Bytes| -> Sending {
                let event: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let text = |value: &serde_json::Value| value.as_str().unwrap().to_owned();
                let (room, id) = (text(&event["room"]["name"]), text(&event["id"]));
                let mut seen = seen.lock().unwrap();
                let before = seen.iter().filter(|(_, other, _)| *other == room).count();
                let answer = answer(&room, before);
                seen.push((start.elapsed(), room, id));
                match answer {
                    Some(answer) => Box::pin(std::future::ready(answer)),
                    None => Box::pin(std::future::pending()),
                }
            };
            Self {
                deliverer: Deliverer::new(Box::new(post), limits),
                tries,
            }
        }

        fn tell(&self, room: &str, id: &str) {
            self.deliverer.take(&event("participant_joined", room, id));
        }

        async fn emptied(&self) {
            self.deliverer.emptied().await;
        }

        /// The seconds of the tries for `room`, and the events.
        fn tries(&self, room: &str) -> Vec<(u64, String)> {
            let tries = self.tries.lock().unwrap();
            let tries = tries.iter().filter(|(_, other, _)| other == room);
            tries
                .map(|(at, _, id)| (at.as_secs(), id.clone()))
                .collect()
        }
    }

    fn event(event: &str, room: &str, id: &str) -> pb::WebhookEvent {
        pb::WebhookEvent {
            event: event.into(),
            id: id.into(),
            room: Some(pb::Room {
                name: room.into(),
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    fn at(tries: &[(u64, String)]) -> Vec<u64> {
        tries.iter().map(|(at, _)| *at).collect()
    }

    fn ids(tries: &[(u64, String)]) -> Vec<&str> {
        tries.iter().map(|(_, id)| id.as_str()).collect()
    }

    #[test]
    fn an_answer_says_whether_another_try_can_help() {
        for status in [200, 204] {
            assert_eq!(Verdict::on(Answer::Status(status, None)), Verdict::Taken);
        }
        for status in [401, 404, 408, 429, 500, 502, 503, 504] {
            assert_eq!(Verdict::on(Answer::Status(status, None)), Verdict::Later);
        }
        for status in [301, 302, 307, 308, 400, 409, 413, 415] {
            assert_eq!(Verdict::on(Answer::Status(status, None)), Verdict::Never);
        }
        assert_eq!(Verdict::on(Answer::Nothing), Verdict::Later);
    }

    #[tokio::test(start_paused = true)]
    async fn an_event_is_sent_again_with_growing_pauses_until_it_is_taken() {
        let receiver = Receiver::new(
            |_| {},
            |_, before| {
                Some(if before < 8 {
                    Answer::Status(503, None)
                } else {
                    OK
                })
            },
        );
        receiver.tell("standup", "EV_1");
        receiver.tell("standup", "EV_2");
        receiver.emptied().await;
        let tries = receiver.tries("standup");
        assert_eq!(at(&tries), [0, 1, 3, 7, 15, 31, 63, 123, 183, 183]);
        let (last, first) = tries.split_last().unwrap();
        assert!(first.iter().all(|(_, id)| id == "EV_1"), "one id over all");
        assert_eq!(last.1, "EV_2", "and the next one only after it");
        assert_eq!(receiver.deliverer.lost(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn the_api_server_can_ask_for_a_longer_pause_up_to_a_limit() {
        let receiver = Receiver::new(
            |_| {},
            |_, before| {
                let after = [60, 0, 86_400].get(before).copied();
                Some(after.map_or(OK, |after| {
                    Answer::Status(503, Some(Duration::from_secs(after)))
                }))
            },
        );
        receiver.tell("standup", "EV_1");
        receiver.emptied().await;
        // A minute as asked, two seconds although none was asked for, and five minutes at most.
        assert_eq!(at(&receiver.tries("standup")), [0, 60, 62, 362]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_room_that_gets_no_answer_holds_up_no_other_room() {
        let receiver = Receiver::new(
            |_| {},
            |room, before| (room != "standup" || before >= 2).then_some(OK),
        );
        receiver.tell("standup", "EV_1");
        for id in ["EV_2", "EV_3", "EV_4"] {
            receiver.tell("retro", id);
        }
        receiver.emptied().await;
        let retro = receiver.tries("retro");
        assert_eq!(at(&retro), [0, 0, 0]);
        assert_eq!(ids(&retro), ["EV_2", "EV_3", "EV_4"]);
        // Ten seconds for each try, and the pauses in between.
        assert_eq!(at(&receiver.tries("standup")), [0, 11, 23]);
    }

    #[tokio::test(start_paused = true)]
    async fn only_so_many_tries_are_under_way_at_once() {
        let receiver = Receiver::new(
            |limits| limits.tries_at_once = 2,
            |_, before| (before > 0).then_some(OK),
        );
        for room in ["a", "b", "c"] {
            receiver.tell(room, "EV_1");
        }
        receiver.emptied().await;
        let first = |room| receiver.tries(room)[0].0;
        let mut starts = [first("a"), first("b"), first("c")];
        starts.sort_unstable();
        assert_eq!(starts, [0, 0, 10]);
    }

    #[tokio::test(start_paused = true)]
    async fn an_event_that_will_never_be_taken_makes_way_for_the_next() {
        let receiver = Receiver::new(
            |_| {},
            |_, before| {
                Some(if before == 0 {
                    Answer::Status(400, None)
                } else {
                    OK
                })
            },
        );
        receiver.tell("standup", "EV_1");
        receiver.tell("standup", "EV_2");
        receiver.emptied().await;
        let tries = receiver.tries("standup");
        assert_eq!(at(&tries), [0, 0]);
        assert_eq!(ids(&tries), ["EV_1", "EV_2"]);
        assert_eq!(receiver.deliverer.lost(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_event_is_given_up_when_it_says_nothing_new_any_more() {
        let receiver = Receiver::new(|_| {}, |_, _| Some(Answer::Nothing));
        receiver.tell("standup", "EV_1");
        receiver.emptied().await;
        let last = receiver.tries("standup").last().unwrap().0;
        let keep = WebhookLimits::default().keep.as_secs();
        assert!((keep..=keep + 60).contains(&last), "{last}");
        assert_eq!(receiver.deliverer.lost(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_event_that_is_dropped_while_it_waits_is_not_sent_again() {
        let receiver = Receiver::new(
            |limits| limits.room_events = 1,
            |_, before| Some(if before == 0 { Answer::Nothing } else { OK }),
        );
        receiver.tell("standup", "EV_1");
        tokio::time::sleep(Duration::from_millis(500)).await;
        receiver
            .deliverer
            .take(&event("room_finished", "standup", "EV_2"));
        receiver.emptied().await;
        assert_eq!(ids(&receiver.tries("standup")), ["EV_1", "EV_2"]);
        assert_eq!(receiver.deliverer.lost(), 1, "it counts once");
    }

    /// The first one is dropped while the API server takes it.
    #[tokio::test(start_paused = true)]
    async fn an_event_that_arrives_after_it_was_dropped_is_not_lost() {
        let limits = WebhookLimits {
            room_events: 1,
            ..Default::default()
        };
        let post = |_: Bytes| -> Sending {
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                OK
            })
        };
        let deliverer = Deliverer::new(Box::new(post), limits);
        deliverer.take(&event("participant_joined", "standup", "EV_1"));
        tokio::time::sleep(Duration::from_millis(500)).await;
        deliverer.take(&event("room_finished", "standup", "EV_2"));
        assert_eq!(deliverer.waiting(), 1);
        deliverer.emptied().await;
        assert_eq!(deliverer.lost(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn at_the_end_of_the_process_nothing_waits_for_its_pause() {
        let receiver = Receiver::new(
            |_| {},
            |_, before| Some(if before < 9 { Answer::Nothing } else { OK }),
        );
        receiver.tell("standup", "EV_1");
        // The seventh try was at 63 seconds, and the next would be at 123.
        tokio::time::sleep(Duration::from_secs(70)).await;
        assert_eq!(receiver.tries("standup").len(), 7);
        receiver.deliverer.close();
        receiver.emptied().await;
        assert_eq!(at(&receiver.tries("standup"))[7..], [70, 70, 71]);
    }

    #[test]
    fn an_event_over_the_size_of_our_endpoint_goes_without_its_tracks() {
        let mut large = event("participant_left", "standup", "EV_1");
        large.participant = Some(pb::ParticipantInfo {
            sid: "PA_1".into(),
            tracks: vec![
                pb::TrackInfo {
                    name: "n".repeat(1000),
                    ..Default::default()
                };
                300
            ],
            ..Default::default()
        });
        let body = written(&large);
        assert!(body.len() < 1000);
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["participant"]["sid"], "PA_1");
    }
}
