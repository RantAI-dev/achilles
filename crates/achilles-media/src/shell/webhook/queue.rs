//! The events that wait for the API server.
//!
//! Each room has its own row, and its oldest event is delivered first. When a limit is passed,
//! the event that matters least is dropped, the oldest first: tracks and the start of a room, then
//! people who come and go, and last the end of a room. The end also says that everybody left, so
//! it makes good for everything before it. Without it a meeting stays open in the product.

use std::cmp::Reverse;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

use bytes::Bytes;
use tokio::time::Instant;

use super::WebhookLimits;

/// What an event is worth, the least first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Weight {
    /// Nothing in the product depends on it.
    Detail,
    /// Somebody came or went.
    Person,
    /// The room is over.
    End,
}

impl Weight {
    fn of(event: &str) -> Self {
        match event {
            "room_finished" => Self::End,
            "participant_joined" | "participant_left" => Self::Person,
            _ => Self::Detail,
        }
    }
}

/// One event, written as it will be sent.
pub(super) struct Letter {
    number: u64,
    pub(super) room: String,
    pub(super) event: String,
    pub(super) weight: Weight,
    pub(super) body: Bytes,
    pub(super) since: Instant,
}

#[derive(Default)]
struct Row {
    letters: VecDeque<Arc<Letter>>,
    bytes: usize,
    /// The event that is being delivered.
    out: Option<u64>,
}

impl Row {
    /// Where the event is that would be dropped first, and what it is worth.
    fn lightest(&self) -> Option<(usize, Weight)> {
        let weights = self.letters.iter().map(|letter| letter.weight).enumerate();
        // The first one of several that are equal, which is the oldest.
        weights.min_by_key(|(_, weight)| *weight)
    }
}

pub(super) struct Pushed {
    /// The room had no row, so nobody delivers it yet.
    pub(super) new_row: bool,
    /// Without the event that is being delivered. It may still arrive, so whoever delivers it
    /// knows best whether it is lost.
    pub(super) dropped: Vec<Arc<Letter>>,
}

pub(super) struct Queue {
    rows: HashMap<String, Row>,
    letters: usize,
    bytes: usize,
    next: u64,
    limits: WebhookLimits,
}

impl Queue {
    pub(super) fn new(limits: WebhookLimits) -> Self {
        Self {
            rows: HashMap::new(),
            letters: 0,
            bytes: 0,
            next: 0,
            limits,
        }
    }

    pub(super) fn len(&self) -> usize {
        self.letters
    }

    /// How many ends of rooms wait.
    pub(super) fn ends(&self) -> usize {
        let letters = self.rows.values().flat_map(|row| &row.letters);
        letters
            .filter(|letter| letter.weight == Weight::End)
            .count()
    }

    pub(super) fn push(&mut self, room: &str, event: &str, body: Bytes) -> Pushed {
        self.next += 1;
        self.letters += 1;
        self.bytes += body.len();
        let new_row = !self.rows.contains_key(room);
        let row = self.rows.entry(room.to_owned()).or_default();
        row.bytes += body.len();
        row.letters.push_back(Arc::new(Letter {
            number: self.next,
            room: room.to_owned(),
            event: event.to_owned(),
            weight: Weight::of(event),
            body,
            since: Instant::now(),
        }));
        let mut dropped = Vec::new();
        while self.row_is_too_long(room) {
            dropped.extend(self.drop_one(room));
        }
        while self.letters > self.limits.events || self.bytes > self.limits.bytes {
            let Some(room) = self.next_to_lose_one() else {
                break;
            };
            dropped.extend(self.drop_one(&room));
        }
        dropped.retain(|letter| !self.is_out(letter));
        Pushed { new_row, dropped }
    }

    /// The event the room waits with. When there is none its row goes, so whoever delivers it can
    /// stop: the next event makes a new row.
    pub(super) fn first(&mut self, room: &str) -> Option<Arc<Letter>> {
        let row = self.rows.get_mut(room)?;
        let first = row.letters.front().cloned();
        row.out = first.as_ref().map(|letter| letter.number);
        if first.is_none() {
            self.rows.remove(room);
        }
        first
    }

    fn is_out(&self, letter: &Letter) -> bool {
        let row = self.rows.get(&letter.room);
        row.is_some_and(|row| row.out == Some(letter.number))
    }

    /// Whether nobody has dropped the event since [`Queue::first`] returned it.
    pub(super) fn is_first(&self, letter: &Letter) -> bool {
        let first = self
            .rows
            .get(&letter.room)
            .and_then(|row| row.letters.front());
        first.is_some_and(|first| first.number == letter.number)
    }

    /// The event is delivered or given up.
    pub(super) fn done(&mut self, letter: &Letter) {
        if self.is_first(letter)
            && let Some(row) = self.rows.get_mut(&letter.room)
        {
            row.letters.pop_front();
            row.bytes = row.bytes.saturating_sub(letter.body.len());
            self.forget(letter);
        }
    }

    fn forget(&mut self, letter: &Letter) {
        self.letters = self.letters.saturating_sub(1);
        self.bytes = self.bytes.saturating_sub(letter.body.len());
    }

    fn row_is_too_long(&self, room: &str) -> bool {
        self.rows.get(room).is_some_and(|row| {
            row.letters.len() > self.limits.room_events || row.bytes > self.limits.room_bytes
        })
    }

    /// Of the rooms with the least important event, the one where most waits.
    fn next_to_lose_one(&self) -> Option<String> {
        let rooms = self.rows.iter().filter_map(|(room, row)| {
            let (_, weight) = row.lightest()?;
            Some((room, (weight, Reverse(row.letters.len()))))
        });
        let (room, _) = rooms.min_by_key(|(_, order)| *order)?;
        Some(room.clone())
    }

    fn drop_one(&mut self, room: &str) -> Option<Arc<Letter>> {
        let row = self.rows.get_mut(room)?;
        let (place, _) = row.lightest()?;
        let letter = row.letters.remove(place)?;
        row.bytes = row.bytes.saturating_sub(letter.body.len());
        self.forget(&letter);
        Some(letter)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "tests")]

    use super::*;

    const JOINED: &str = "participant_joined";
    const TRACK: &str = "track_published";
    const END: &str = "room_finished";

    fn queue(change: impl FnOnce(&mut WebhookLimits)) -> Queue {
        let mut limits = WebhookLimits::default();
        change(&mut limits);
        Queue::new(limits)
    }

    fn body(text: &'static str) -> Bytes {
        Bytes::from_static(text.as_bytes())
    }

    fn texts(letters: &[Arc<Letter>]) -> Vec<&[u8]> {
        letters.iter().map(|letter| letter.body.as_ref()).collect()
    }

    /// Everything that waits for `room`, in order.
    fn rest(queue: &mut Queue, room: &str) -> Vec<Bytes> {
        let mut rest = Vec::new();
        while let Some(letter) = queue.first(room) {
            queue.done(&letter);
            rest.push(letter.body.clone());
        }
        rest
    }

    #[test]
    fn a_room_is_delivered_in_order_and_its_row_ends_when_it_is_empty() {
        let mut queue = queue(|_| {});
        assert!(queue.push("standup", JOINED, body("1")).new_row);
        assert!(!queue.push("standup", END, body("2")).new_row);
        assert!(queue.push("retro", JOINED, body("3")).new_row);
        assert_eq!((queue.len(), queue.ends()), (3, 1));
        assert_eq!(rest(&mut queue, "standup"), ["1", "2"]);
        assert_eq!((queue.len(), queue.bytes), (1, 1));
        assert!(queue.push("standup", JOINED, body("4")).new_row);
        assert_eq!(rest(&mut queue, "retro"), ["3"]);
    }

    #[test]
    fn the_least_important_and_then_the_oldest_goes_first() {
        let mut queue = queue(|limits| limits.room_events = 3);
        for (event, text) in [(JOINED, "1"), (TRACK, "2"), (TRACK, "3")] {
            assert!(queue.push("standup", event, body(text)).dropped.is_empty());
        }
        let mut dropped = |event, text| {
            let pushed = queue.push("standup", event, body(text));
            texts(&pushed.dropped).concat()
        };
        assert_eq!(dropped(JOINED, "4"), b"2");
        assert_eq!(dropped(END, "5"), b"3");
        assert_eq!(dropped(TRACK, "6"), b"6", "the new one matters least");
        assert_eq!(dropped(JOINED, "7"), b"1");
        assert_eq!(dropped(END, "8"), b"4");
        assert_eq!(dropped(END, "9"), b"7");
        assert_eq!(dropped(JOINED, "a"), b"a");
        assert_eq!(rest(&mut queue, "standup"), ["5", "8", "9"]);
        assert_eq!((queue.len(), queue.bytes), (0, 0));
    }

    #[test]
    fn a_room_has_a_limit_in_bytes() {
        let mut queue = queue(|limits| limits.room_bytes = 10);
        queue.push("standup", JOINED, body("123456"));
        queue.push("retro", JOINED, body("123456"));
        let pushed = queue.push("standup", JOINED, body("abcdef"));
        assert_eq!(texts(&pushed.dropped), [b"123456"]);
        // One that is too large by itself leaves an empty row, which then ends.
        let pushed = queue.push("other", END, body("12345678901"));
        assert!(pushed.new_row && pushed.dropped.len() == 1);
        assert!(queue.first("other").is_none());
        assert_eq!((queue.len(), queue.bytes), (2, 12));
    }

    #[test]
    fn at_the_limit_for_all_the_room_with_most_loses_first_and_ends_stay() {
        let mut queue = queue(|limits| limits.events = 4);
        queue.push("quiet", JOINED, body("1"));
        queue.push("over", END, body("2"));
        queue.push("busy", JOINED, body("3"));
        queue.push("busy", JOINED, body("4"));
        assert_eq!(
            texts(&queue.push("new", JOINED, body("5")).dropped),
            [b"3"],
            "the busy one had two"
        );
        assert_eq!(texts(&queue.push("new", TRACK, body("6")).dropped), [b"6"]);
        for (room, text) in [("a", "7"), ("b", "8"), ("c", "9")] {
            assert_eq!(queue.push(room, END, body(text)).dropped.len(), 1);
        }
        assert_eq!((queue.len(), queue.ends()), (4, 4));
        assert_eq!(rest(&mut queue, "over"), ["2"]);
    }

    #[test]
    fn all_rooms_together_have_a_limit_in_bytes() {
        let mut queue = queue(|limits| limits.bytes = 10);
        queue.push("standup", JOINED, body("123456"));
        let pushed = queue.push("retro", END, body("123456"));
        assert_eq!(texts(&pushed.dropped), [b"123456"]);
        assert_eq!((queue.len(), queue.ends(), queue.bytes), (1, 1, 6));
    }

    #[test]
    fn an_event_that_was_dropped_while_it_was_sent_takes_no_other_with_it() {
        let mut queue = queue(|limits| limits.room_events = 1);
        queue.push("standup", JOINED, body("1"));
        let sending = queue.first("standup").unwrap();
        let pushed = queue.push("standup", END, body("2"));
        assert!(pushed.dropped.is_empty(), "it may still arrive");
        assert!(!queue.is_first(&sending));
        queue.done(&sending);
        assert_eq!(rest(&mut queue, "standup"), ["2"]);
    }
}
