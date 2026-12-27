//! Who left while somebody was away (see `crate::left`).

use super::wire::{DEWI, MAYA, ROOM, nets, s};
use super::*;
use crate::left::{LOOK_BACK, MOST};
use crate::session::Joined;
use pb::participant_info::State;

/// One engine, a clock of its own, and people who stay as if they had media.
struct Room {
    e: Engine,
    now: Instant,
}

impl Room {
    fn new() -> Self {
        Self { e: engine(), now: Instant::now() }
    }

    fn join_as(&mut self, params: JoinParams) -> Joined {
        let joined = self.e.join(params, self.now).expect("join");
        self.e.parts.get_mut(&joined.pid).expect("joined").state = crate::state::ParticipantState::Active;
        joined
    }

    fn join(&mut self, identity: &str) -> Joined {
        self.join_as(join_params("r", identity, false, false))
    }

    fn say(&mut self, who: &Joined, message: Req) {
        self.e.on_signal(who.pid, pb::SignalRequest { message: Some(message) }, self.now);
    }

    fn ping(&mut self, who: &Joined) {
        self.say(who, Req::Ping(0));
    }

    fn leave(&mut self, who: &Joined) {
        self.say(who, Req::Leave(Default::default()));
    }

    /// `seconds` pass. All that waits is sent before the last.
    fn pass(&mut self, seconds: u64) {
        for _ in 0..seconds * 10 {
            self.now += Duration::from_millis(100);
            self.e.tick(self.now);
        }
    }

    fn resume_as(&mut self, params: JoinParams) -> Told {
        let joined = self.e.join(JoinParams { reconnect: true, ..params }, self.now).expect("resume");
        told(joined.signal.take_all())
    }

    /// What the client is told when it comes back.
    fn resume(&mut self, identity: &str) -> Told {
        self.resume_as(join_params("r", identity, false, true))
    }

    fn remembered(&self) -> usize {
        self.e.rooms["r"].who_left.len()
    }
}

/// The updates that a client gets when it comes back.
struct Told {
    gone: Vec<pb::ParticipantInfo>,
    there: Vec<pb::ParticipantInfo>,
}

impl Told {
    fn gone(&self) -> Vec<&str> {
        self.gone.iter().map(|i| &i.sid[..]).collect()
    }

    fn there(&self) -> Vec<&str> {
        self.there.iter().map(|i| &i.sid[..]).collect()
    }
}

/// The answer comes first, then at most one update with those who left, then the one with those
/// who are there.
fn told(items: Vec<crate::SignalItem>) -> Told {
    let mut messages = items.into_iter().filter_map(|i| i.into_message().message);
    assert!(matches!(messages.next(), Some(Resp::Reconnect(_))));
    let mut updates: Vec<_> = messages
        .map_while(|m| match m {
            Resp::Update(u) => Some(u.participants),
            _ => None,
        })
        .collect();
    let there = updates.pop().expect("those who are there");
    let gone = updates.pop().unwrap_or_default();
    assert!(updates.is_empty());
    assert!(gone.iter().all(|i| i.state() == State::Disconnected) && there.iter().all(|i| i.state() != State::Disconnected));
    Told { gone, there }
}

/// Raka leaves while Maya has no signal connection. Her media goes on.
#[test]
fn who_left_while_somebody_was_away_is_told_after_the_resume() {
    for mut net in nets() {
        let raka = net.join(ROOM, "raka");
        net.talk(s(1.0));
        for who in [MAYA, DEWI] {
            net.signal(who, Req::Ping(0));
        }
        net.talk(s(1.0));
        net.clients[MAYA].is_mute = true;
        net.signal(raka, Req::Leave(Default::default()));
        net.talk(s(6.0));
        let seen = net.clients[DEWI].others["raka"].clone();
        assert_eq!(seen.state(), State::Disconnected);

        let params = JoinParams { reconnect: true, single_pc: net.single_pc, ..join_params(ROOM, "maya", false, true) };
        let told = told(net.engines[0].join(params, net.now).expect("resume").signal.take_all());
        let left = pb::ParticipantInfo {
            sid: net.clients[raka].joined.sid.clone(),
            identity: "raka".into(),
            version: seen.version,
            state: State::Disconnected as i32,
            ..Default::default()
        };
        assert_eq!(told.gone, [left]);
        let mut there: Vec<_> = told.there.iter().map(|i| &i.identity[..]).collect();
        there.sort_unstable();
        assert_eq!(there, ["dewi", "maya"]);
    }
}

/// `after` seconds after Raka left the last message of Maya came. Dewi sends none, so Raka is
/// remembered.
fn told_when_heard(after: u64) -> usize {
    let mut r = Room::new();
    r.join("dewi");
    let (maya, raka) = (r.join("maya"), r.join("raka"));
    r.pass(4);
    r.leave(&raka);
    // the others are told
    r.e.flush_batched_updates(r.now);
    r.pass(after);
    r.ping(&maya);
    r.pass(60);
    r.resume("maya").gone.len()
}

#[test]
fn who_left_shortly_before_the_last_message_is_told_too() {
    let look_back = LOOK_BACK.as_secs();
    assert_eq!([0, look_back - 1, look_back + 1].map(told_when_heard), [1, 1, 0]);
}

/// The update that says so waits for the next batch.
#[test]
fn who_left_a_moment_ago_is_told_at_once() {
    let mut r = Room::new();
    let (_maya, raka) = (r.join("maya"), r.join("raka"));
    r.pass(4);
    let budi = r.join("budi");
    r.pass(1);
    r.leave(&raka);
    r.leave(&budi);
    assert!(!r.e.rooms["r"].batched_updates.is_empty());
    let mut told = r.resume("maya").gone;
    told.sort_by(|a, b| b.identity.cmp(&a.identity));
    assert_eq!(told.iter().map(|i| &i.sid).collect::<Vec<_>>(), [&raka.sid, &budi.sid]);
}

/// Media goes on without a message, however long. Who left is remembered until the last one who
/// may not know it has been heard.
#[test]
fn who_left_is_remembered_while_somebody_may_not_know_it() {
    let mut r = Room::new();
    let (maya, dewi, raka) = (r.join("maya"), r.join("dewi"), r.join("raka"));
    r.pass(1);
    r.leave(&raka);
    for _ in 0..60 {
        r.pass(10);
        r.ping(&dewi);
    }
    assert_eq!(r.remembered(), 1);
    assert_eq!(r.resume("maya").gone(), [&raka.sid]);
    // the new connection may break as well before anything arrives
    r.pass(10);
    assert_eq!(r.resume("maya").gone(), [&raka.sid]);
    r.ping(&maya);
    r.ping(&dewi);
    r.pass(1);
    assert_eq!((r.remembered(), r.resume("maya").gone.len()), (0, 0));
}

/// Such a person has no signal connection that could come back.
#[test]
fn a_person_without_a_signal_connection_needs_no_memory() {
    let mut r = Room::new();
    let (maya, whip, raka) = (r.join("maya"), r.join("whip"), r.join("raka"));
    r.e.parts.get_mut(&whip.pid).expect("whip").one_shot = true;
    r.pass(1);
    r.leave(&raka);
    r.pass(10);
    assert_eq!(r.remembered(), 1);
    r.ping(&maya);
    r.pass(1);
    assert_eq!(r.remembered(), 0);
    // and when only such people are left
    r.leave(&maya);
    r.pass(10);
    assert_eq!(r.remembered(), 0);
}

#[test]
fn who_came_back_meanwhile_is_told_as_gone_and_then_as_new() {
    let mut r = Room::new();
    let (_maya, raka) = (r.join("maya"), r.join("raka"));
    r.pass(10);
    r.leave(&raka);
    r.pass(5);
    let again = r.join("raka");
    r.pass(5);
    let told = r.resume("maya");
    assert_eq!(told.gone(), [&raka.sid]);
    assert!(told.there().contains(&&again.sid[..]) && !told.there().contains(&&raka.sid[..]));
}

/// A client that goes by the identity would drop the person who is there.
#[test]
fn who_was_seen_to_come_back_is_not_told_as_gone() {
    let mut r = Room::new();
    let (maya, raka) = (r.join("maya"), r.join("raka"));
    r.pass(10);
    r.leave(&raka);
    let again = r.join("raka");
    r.pass(1);
    r.ping(&maya);
    // more is told of the new session later
    r.e.touch_info(again.pid);
    r.pass(5);
    let told = r.resume("maya");
    assert_eq!(told.gone.len(), 0);
    assert!(told.there().contains(&&again.sid[..]));
    // but the end of the second session is told
    r.leave(&again);
    r.pass(5);
    assert_eq!(r.resume("maya").gone(), [&again.sid]);
}

/// Her second session took the place of the first, in which she published. The others hear of the
/// second a little later.
#[test]
fn a_client_is_not_told_that_it_is_gone_itself() {
    let mut r = Room::new();
    r.join("dewi");
    let first = r.join("maya");
    r.pass(10);
    fake_track(&mut r.e, first.pid, MediaKind::Audio);
    let second = r.join("maya");
    r.pass(5);
    let told = r.resume("maya");
    assert_eq!(told.gone.len(), 0);
    assert!(told.there().contains(&&second.sid[..]));
    assert_eq!(r.resume("dewi").gone(), [&first.sid]);
}

#[test]
fn a_hidden_person_is_not_named() {
    let mut r = Room::new();
    r.join("maya");
    let mut params = join_params("r", "recorder", false, false);
    params.grants.video.as_mut().expect("a grant").hidden = true;
    let hidden = r.join_as(params);
    r.pass(10);
    r.leave(&hidden);
    // before and after the next batch
    for _ in 0..2 {
        let told = r.resume("maya");
        assert_eq!((told.gone.len(), told.there.len()), (0, 1));
        r.pass(5);
    }
}

#[test]
fn only_the_last_ones_are_remembered() {
    let mut r = Room::new();
    r.join("maya");
    let mut sids = Vec::new();
    for n in 0..MOST + 5 {
        let guest = r.join(&format!("guest-{n}"));
        r.e.flush_batched_updates(r.now + s(10.0) * n as u32);
        r.leave(&guest);
        sids.push(guest.sid);
    }
    r.e.flush_batched_updates(r.now + s(10_000.0));
    assert_eq!(r.remembered(), MOST);
    assert_eq!(r.resume("maya").gone(), sids[5..]);
}

/// As in LiveKit: those clients take the list of those who are there.
#[test]
fn a_client_with_an_old_protocol_is_not_told() {
    for (protocol, count) in [(8, 0), (9, 1)] {
        let mut r = Room::new();
        let params = || JoinParams {
            client: pb::ClientInfo { protocol, ..Default::default() },
            ..join_params("r", "maya", false, false)
        };
        r.join_as(params());
        let raka = r.join("raka");
        r.pass(1);
        r.leave(&raka);
        r.pass(5);
        assert_eq!(r.resume_as(params()).gone.len(), count);
    }
}
