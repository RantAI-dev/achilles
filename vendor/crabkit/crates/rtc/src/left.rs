//! Who left a room while somebody was away. What was sent on a signal connection that is gone may
//! not have arrived, so a client that comes back is told once more who left meanwhile. The full
//! update after that says only who is there.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use crabkit_proto as pb;
use pb::participant_info::State;

use crate::engine::Engine;
use crate::state::Pid;

/// The last message of a client may have waited on its way while nothing reached the client any
/// more. So it is told of those who left up to this long before (as LiveKit does).
pub(crate) const LOOK_BACK: Duration = Duration::from_secs(3);
/// More than this many are not remembered, the oldest go first (as in LiveKit).
pub(crate) const MOST: usize = 128;

struct Left {
    /// when the others were told
    at: Instant,
    sid: String,
    identity: String,
    version: u32,
    /// when the others were told of the next session with this identity
    is_back: Option<Instant>,
}

/// Those who left a room, oldest first, for as long as somebody there may not know it.
#[derive(Default)]
pub struct WhoLeft(VecDeque<Left>);

/// All that is said of somebody who is gone.
fn gone(sid: &str, identity: &str, version: u32) -> pb::ParticipantInfo {
    pb::ParticipantInfo {
        sid: sid.into(),
        identity: identity.into(),
        version,
        state: State::Disconnected as i32,
        ..Default::default()
    }
}

impl WhoLeft {
    /// The others in the room are told this at `now`.
    pub(crate) fn note(&mut self, infos: &[pb::ParticipantInfo], now: Instant) {
        for info in infos {
            if info.state() == State::Disconnected {
                if self.0.len() == MOST {
                    self.0.pop_front();
                }
                let (sid, identity) = (info.sid.clone(), info.identity.clone());
                self.0.push_back(Left { at: now, sid, identity, version: info.version, is_back: None });
            } else {
                for left in self.0.iter_mut().filter(|l| l.identity == info.identity) {
                    left.is_back.get_or_insert(now);
                }
            }
        }
    }

    /// Those of whom a client that was last heard at `heard` may not know that they left. Who came
    /// back before that is there for the client, which may go by the identity.
    fn missed(&self, heard: Instant) -> impl Iterator<Item = &Left> {
        self.0.iter().filter(move |l| l.at + LOOK_BACK >= heard && l.is_back.is_none_or(|at| at > heard))
    }

    /// Everybody in the room was heard at `heard` or later.
    fn forget_before(&mut self, heard: Instant) {
        self.0.retain(|l| l.at + LOOK_BACK >= heard);
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }
}

impl Engine {
    /// Who left the room of `pid`, as far as its client may not know it.
    pub(crate) fn who_left(&self, pid: Pid) -> Vec<pb::ParticipantInfo> {
        let p = &self.parts[&pid];
        let Some(room) = self.rooms.get(&p.room) else { return Vec::new() };
        // the others are not told of these yet
        let waiting = room.batched_updates.values().filter(|i| i.state() == State::Disconnected);
        let all = room.who_left.missed(p.heard_at).map(|l| gone(&l.sid, &l.identity, l.version));
        // an earlier session of the client itself is none of the others
        all.chain(waiting.map(|i| gone(&i.sid, &i.identity, i.version))).filter(|i| i.identity != p.identity).collect()
    }

    /// Tick: drops what no client can need any more. Time alone drops nothing, because a person
    /// stays without a message for as long as the media goes on.
    pub(crate) fn forget_who_left(&mut self) {
        for room in self.rooms.values_mut().filter(|r| !r.who_left.0.is_empty()) {
            let people = room.participants.iter().filter_map(|pid| self.parts.get(pid));
            match people.filter(|p| !p.one_shot).map(|p| p.heard_at).min() {
                Some(heard) => room.who_left.forget_before(heard),
                None => room.who_left.0.clear(),
            }
        }
    }
}
