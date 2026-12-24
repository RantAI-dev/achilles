//! What the API server has been told: which rooms are open, and who is in them.
//!
//! When the engine reports that events were lost, the ledger is compared with the rooms and
//! people that are there. A room that is gone has finished, and somebody who is gone has left.
//! Neither is a guess: only the time of it is unknown, so the event has the time it was noticed.
//!
//! The comparison takes a moment, and the engine goes on meanwhile. Whatever it reports in that
//! moment is already right, so the ledger notes what changed since the question and leaves it out.
//! When more events are lost meanwhile, the question is asked again.

use std::collections::{HashMap, HashSet};

use crabkit_proto as pb;
use crabkit_rtc::ids::{EVENT_PREFIX, new_id};
use pb::participant_info::State;

/// The rooms that are there, with their people.
pub(crate) type Picture = Vec<(pb::Room, Vec<pb::ParticipantInfo>)>;

struct Open {
    room: pb::Room,
    /// By `sid`: somebody who comes back is another participant.
    people: HashMap<String, pb::ParticipantInfo>,
}

impl Open {
    fn new(room: pb::Room) -> Self {
        Self {
            room,
            people: HashMap::new(),
        }
    }
}

#[derive(Default)]
pub(crate) struct Ledger {
    /// By name. There is one room of a name at a time.
    open: HashMap<String, Open>,
    /// Rooms by name and people by `sid` that the engine has reported since the last question.
    changed_rooms: HashSet<String>,
    changed_people: HashSet<String>,
    asking: bool,
}

impl Ledger {
    /// Notes an event on its way to the API server. Returns one that has to go before it.
    pub(crate) fn note(&mut self, event: &pb::WebhookEvent, now: i64) -> Option<pb::WebhookEvent> {
        let room = event.room.as_ref()?;
        // Another room of that name is over, although nobody said so. If it were told later, the
        // API server would take it for the end of the new one.
        let replaced = self
            .open
            .get(&room.name)
            .is_some_and(|open| open.room.sid != room.sid);
        let before = if replaced {
            self.open.remove(&room.name)
        } else {
            None
        };
        let person = event.participant.as_ref();
        match event.event.as_str() {
            "room_started" => {
                self.room(room);
                self.changed_room(room);
            }
            "room_finished" => {
                self.open.remove(&room.name);
                self.changed_room(room);
            }
            "participant_joined" => {
                if let Some(person) = person {
                    let open = self.room(room);
                    open.people.insert(person.sid.clone(), brief(person));
                    self.changed_person(person);
                }
            }
            "participant_left" => {
                if let Some(person) = person {
                    if let Some(open) = self.open.get_mut(&room.name) {
                        open.people.remove(&person.sid);
                    }
                    self.changed_person(person);
                }
            }
            _ => {}
        }
        let reason = pb::RoomEndReason::RoomEndUnknown;
        before.map(|open| finished(open.room, reason, now))
    }

    fn room(&mut self, room: &pb::Room) -> &mut Open {
        self.open
            .entry(room.name.clone())
            .or_insert_with(|| Open::new(room.clone()))
    }

    fn changed_room(&mut self, room: &pb::Room) {
        if self.asking {
            self.changed_rooms.insert(room.name.clone());
        }
    }

    fn changed_person(&mut self, person: &pb::ParticipantInfo) {
        if self.asking {
            self.changed_people.insert(person.sid.clone());
        }
    }

    /// Events were lost, and the engine is about to be asked what is there.
    pub(crate) fn ask(&mut self) {
        self.forget_changes();
        self.asking = true;
    }

    fn forget_changes(&mut self) {
        self.asking = false;
        self.changed_rooms.clear();
        self.changed_people.clear();
    }

    /// What the API server has to be told so that it knows what is in `picture`. Every event the
    /// engine reported before the picture was taken has to be noted already.
    pub(crate) fn compare(&mut self, picture: Picture, now: i64) -> Vec<pb::WebhookEvent> {
        let mut missing = Vec::new();
        let there: HashSet<(&str, &str)> = picture
            .iter()
            .map(|(room, _)| (room.name.as_str(), room.sid.as_str()))
            .collect();
        let changed_rooms = std::mem::take(&mut self.changed_rooms);
        let changed = std::mem::take(&mut self.changed_people);
        let gone = self.open.extract_if(|name, open| {
            let known = (name.as_str(), open.room.sid.as_str());
            !changed_rooms.contains(name) && !there.contains(&known)
        });
        for (_, open) in gone {
            let reason = pb::RoomEndReason::RoomEndUnknown;
            missing.push(finished(open.room, reason, now));
        }
        for (room, people) in picture {
            // The engine has said what became of the room, and the picture may show it as it was
            // before. Its people count only when it is still the same one.
            let same = |open: &Open| open.room.sid == room.sid;
            if changed_rooms.contains(&room.name) && !self.open.get(&room.name).is_some_and(same) {
                continue;
            }
            let open = self.room(&room);
            let is_there = |sid: &str| people.iter().any(|person| person.sid == sid);
            let left = open
                .people
                .extract_if(|sid, _| !changed.contains(sid) && !is_there(sid));
            for (_, person) in left {
                missing.push(about(&room, "participant_left", person, now));
            }
            for person in &people {
                // The engine reports somebody when their connection is up.
                let active = person.state == State::Active as i32;
                let known = open.people.contains_key(&person.sid);
                if active && !known && !changed.contains(&person.sid) {
                    let person = brief(person);
                    open.people.insert(person.sid.clone(), person.clone());
                    missing.push(about(&room, "participant_joined", person, now));
                }
            }
        }
        self.forget_changes();
        missing
    }

    /// The engine has ended, and every room with it. Returns the ends it did not report.
    pub(crate) fn end_all(&mut self, now: i64) -> Vec<pb::WebhookEvent> {
        let reason = pb::RoomEndReason::RoomEndServerShutdown;
        let open = std::mem::take(&mut self.open).into_values();
        open.map(|open| finished(open.room, reason, now)).collect()
    }
}

/// Who somebody is, without what changes and what is large.
fn brief(person: &pb::ParticipantInfo) -> pb::ParticipantInfo {
    pb::ParticipantInfo {
        sid: person.sid.clone(),
        identity: person.identity.clone(),
        name: person.name.clone(),
        kind: person.kind,
        permission: person.permission.clone(),
        joined_at: person.joined_at,
        joined_at_ms: person.joined_at_ms,
        ..Default::default()
    }
}

fn finished(room: pb::Room, reason: pb::RoomEndReason, now: i64) -> pb::WebhookEvent {
    pb::WebhookEvent {
        event: "room_finished".into(),
        id: new_id(EVENT_PREFIX),
        created_at: now,
        room: Some(room),
        room_end_reason: reason as i32,
        ..Default::default()
    }
}

fn about(room: &pb::Room, event: &str, person: pb::ParticipantInfo, now: i64) -> pb::WebhookEvent {
    pb::WebhookEvent {
        event: event.into(),
        id: new_id(EVENT_PREFIX),
        created_at: now,
        room: Some(room.clone()),
        participant: Some(person),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]

    use super::*;

    const NOW: i64 = 1_766_570_400;

    fn room(name: &str, sid: &str) -> pb::Room {
        pb::Room {
            name: name.into(),
            sid: sid.into(),
            ..Default::default()
        }
    }

    fn person(sid: &str) -> pb::ParticipantInfo {
        pb::ParticipantInfo {
            sid: sid.into(),
            identity: format!("identity of {sid}"),
            state: State::Active as i32,
            metadata: "large".into(),
            ..Default::default()
        }
    }

    fn event(name: &str, room: &pb::Room, sid: Option<&str>) -> pb::WebhookEvent {
        pb::WebhookEvent {
            event: name.into(),
            room: Some(room.clone()),
            participant: sid.map(person),
            ..Default::default()
        }
    }

    /// A ledger with one room in which the people with `sids` are.
    fn ledger(room: &pb::Room, sids: &[&str]) -> Ledger {
        let mut ledger = Ledger::default();
        assert_eq!(ledger.note(&event("room_started", room, None), NOW), None);
        for sid in sids {
            let joined = event("participant_joined", room, Some(sid));
            assert_eq!(ledger.note(&joined, NOW), None);
        }
        ledger
    }

    /// Each event with the `sid` of the room or the person it is about, in a fixed order.
    fn told(events: &[pb::WebhookEvent]) -> Vec<(String, String)> {
        let about = |event: &pb::WebhookEvent| {
            let person = event.participant.as_ref().map(|person| person.sid.clone());
            person.unwrap_or_else(|| event.room.as_ref().unwrap().sid.clone())
        };
        let mut told: Vec<_> = events
            .iter()
            .map(|event| (event.event.clone(), about(event)))
            .collect();
        told.sort();
        told
    }

    fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
        let pairs = expected.iter();
        pairs.map(|(a, b)| ((*a).into(), (*b).into())).collect()
    }

    #[test]
    fn what_was_lost_is_found_by_comparing() {
        let (standup, retro) = (room("standup", "RM_1"), room("retro", "RM_2"));
        let mut ledger = ledger(&standup, &["PA_1", "PA_2"]);
        ledger.note(&event("room_started", &retro, None), NOW);
        ledger.ask();
        let planning = room("planning", "RM_3");
        let mut joining = person("PA_5");
        joining.state = State::Joined as i32;
        let picture = vec![
            (standup, vec![person("PA_1"), person("PA_3")]),
            (planning, vec![person("PA_4"), joining]),
        ];
        let missing = ledger.compare(picture.clone(), NOW + 5);
        let expected = [
            ("participant_joined", "PA_3"),
            ("participant_joined", "PA_4"),
            ("participant_left", "PA_2"),
            ("room_finished", "RM_2"),
        ];
        assert_eq!(told(&missing), pairs(&expected));
        for event in &missing {
            assert!(event.id.starts_with("EV_") && event.created_at == NOW + 5);
        }
        let left = missing.iter().find(|e| e.event == "participant_left");
        let left = left.unwrap().participant.as_ref().unwrap();
        assert_eq!(left.identity, "identity of PA_2");
        assert!(left.metadata.is_empty());

        // Now the API server knows, and the same picture says nothing new.
        ledger.ask();
        assert!(ledger.compare(picture, NOW).is_empty());
    }

    /// The picture is older or newer than these events, and either way they are right.
    #[test]
    fn what_the_engine_reports_meanwhile_is_not_told_twice() {
        let (standup, retro) = (room("standup", "RM_1"), room("retro", "RM_2"));
        let mut ledger = ledger(&standup, &["PA_1"]);
        ledger.note(&event("room_started", &retro, None), NOW);
        ledger.ask();
        ledger.note(&event("participant_left", &standup, Some("PA_1")), NOW);
        ledger.note(&event("participant_joined", &standup, Some("PA_2")), NOW);
        ledger.note(&event("room_finished", &retro, None), NOW);
        let picture = vec![
            (standup, vec![person("PA_1")]),
            (retro, vec![person("PA_9")]),
        ];
        assert!(ledger.compare(picture, NOW).is_empty());
        assert_eq!(
            told(&ledger.end_all(NOW)),
            pairs(&[("room_finished", "RM_1")])
        );
    }

    #[test]
    fn people_are_found_in_a_room_that_began_meanwhile() {
        let planning = room("planning", "RM_3");
        let mut ledger = Ledger::default();
        ledger.ask();
        ledger.note(&event("room_started", &planning, None), NOW);
        ledger.note(&event("participant_joined", &planning, Some("PA_1")), NOW);
        ledger.note(&event("participant_joined", &planning, Some("PA_2")), NOW);
        ledger.note(&event("participant_left", &planning, Some("PA_2")), NOW);
        // The second one has left since the picture was taken.
        let people = ["PA_1", "PA_2", "PA_3"].map(person).to_vec();
        let picture = vec![(planning, people)];
        let missing = ledger.compare(picture, NOW);
        assert_eq!(told(&missing), pairs(&[("participant_joined", "PA_3")]));
    }

    /// The picture shows the first one, and the second one has begun since.
    #[test]
    fn nobody_joins_a_room_that_ended_and_came_back_meanwhile() {
        let (old, new) = (room("standup", "RM_1"), room("standup", "RM_2"));
        let mut ledger = ledger(&old, &["PA_1"]);
        ledger.ask();
        ledger.note(&event("room_finished", &old, None), NOW);
        let picture = vec![(old, vec![person("PA_1"), person("PA_2")])];
        ledger.note(&event("room_started", &new, None), NOW);
        ledger.note(&event("participant_joined", &new, Some("PA_3")), NOW);
        assert!(ledger.compare(picture, NOW).is_empty());
        assert_eq!(
            told(&ledger.end_all(NOW)),
            pairs(&[("room_finished", "RM_2")])
        );
    }

    #[test]
    fn the_end_of_a_room_is_told_before_the_next_one_of_that_name_begins() {
        let (old, new) = (room("standup", "RM_1"), room("standup", "RM_2"));
        let mut ledger = ledger(&old, &["PA_1"]);
        let before = ledger.note(&event("participant_joined", &new, Some("PA_2")), NOW);
        assert_eq!(
            told(&[before.unwrap()]),
            pairs(&[("room_finished", "RM_1")])
        );
        assert_eq!(
            told(&ledger.end_all(NOW)),
            pairs(&[("room_finished", "RM_2")])
        );

        // The same when the new one shows only in the picture: its people come after the end.
        let mut ledger = self::ledger(&old, &["PA_1"]);
        ledger.ask();
        let missing = ledger.compare(vec![(new, vec![person("PA_2")])], NOW);
        let events: Vec<&str> = missing.iter().map(|event| event.event.as_str()).collect();
        assert_eq!(events, ["room_finished", "participant_joined"]);
    }

    #[test]
    fn a_room_that_ended_is_not_ended_again() {
        let standup = room("standup", "RM_1");
        let mut ledger = ledger(&standup, &["PA_1"]);
        ledger.note(&event("room_finished", &standup, None), NOW);
        assert!(ledger.end_all(NOW).is_empty());
    }
}
