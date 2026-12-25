//! A person whose network is gone keeps the place for a while, as in LiveKit.
//!
//! No socket closes when a network goes away, so the engine counts from the last
//! packet of the client, for the connection that sends and for the one that
//! receives:
//!
//! 1. [`SILENT_AFTER`]: the others are told that the connection is lost.
//! 2. [`FAILED_AFTER`]: the client is told to resume and its signal connection
//!    is closed. The person, the tracks and the subscriptions stay.
//! 3. [`GONE_AFTER`] later the person is removed.
//!
//! Two events stop the clock, and both need the client itself. A STUN check it
//! signed with the ICE password of this connection: everything goes on by itself.
//! Or a resume with its token: the connections then have the time of the first two
//! steps once more to follow, and the person goes in the end if they do not.
//!
//! The ICE agent has a rule of its own, `Disconnected` 15 s after the last check.
//! It does not end a session: a client checks every few seconds, so it comes at
//! any moment from about 12 s to 15 s after the last packet, and after an ICE
//! restart not at all.

use std::time::{Duration, Instant};

use crabkit_proto as pb;
use pb::signal_response::Message as Resp;
use str0m::media::MediaKind;

use crate::engine::Engine;
use crate::fanout::{DownTrack, Relay};
use crate::pc::PcId;
use crate::state::{ParticipantState, Pid};

/// LiveKit: `iceDisconnectedTimeout`, pkg/rtc/transport.go:83.
pub(crate) const SILENT_AFTER: Duration = Duration::from_secs(10);
/// LiveKit: `iceFailedTimeout`, 5 s more (transport.go:84), noticed at the next of
/// the looks its agent takes every 2 s (`iceKeepaliveInterval`, transport.go:86).
/// This is the latest of them, so that nobody has less time than there.
pub(crate) const FAILED_AFTER: Duration = Duration::from_secs(17);
/// LiveKit: `disconnectCleanupDuration`, pkg/rtc/participant.go:81.
pub(crate) const GONE_AFTER: Duration = Duration::from_secs(5);
/// How long the packets after a signed check count as the client's: anybody can
/// send some with its address. A browser checks at least this often (RFC 7675,
/// section 5.1: every 5 s, give or take a fifth).
const CHECKED_FOR: Duration = Duration::from_secs(6);

/// What the engine makes of the silence of a connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Link {
    #[default]
    Up,
    Silent,
    Failed,
}

/// When a connection last heard from its client.
#[derive(Debug)]
pub struct Heard {
    packet: Instant,
    check: Instant,
    /// the client resumed: the connection has time to follow
    resumed: Instant,
    /// as last reported by [`Heard::look`]
    link: Link,
}

impl Heard {
    pub fn new(now: Instant) -> Self {
        Self { packet: now, check: now, resumed: now, link: Link::Up }
    }

    /// Something came from an address of the client. Once the connection is lost,
    /// only a check brings it back: a packet may be anybody's.
    pub fn packet(&mut self, now: Instant) {
        if self.link == Link::Up {
            self.packet = now;
        }
    }

    /// The ICE agent answers a check. It does that only when the signature is right.
    pub fn check(&mut self, now: Instant) {
        (self.packet, self.check) = (now, now);
    }

    pub fn resumed(&mut self, now: Instant) {
        self.resumed = now;
    }

    /// The state of the connection, if it is another one than at the last look.
    pub fn look(&mut self, now: Instant) -> Option<Link> {
        let last = self.packet.min(self.check + CHECKED_FOR);
        let link = if now.saturating_duration_since(last) < SILENT_AFTER {
            Link::Up
        } else if now.saturating_duration_since(last.max(self.resumed)) < FAILED_AFTER {
            Link::Silent
        } else {
            Link::Failed
        };
        (std::mem::replace(&mut self.link, link) != link).then_some(link)
    }
}

/// How the two connections of a participant are, on its home shard.
#[derive(Debug, Default)]
pub struct Away {
    publisher: Link,
    subscriber: Link,
    /// when the person is removed
    gone_at: Option<Instant>,
}

impl Away {
    pub fn is_lost(&self) -> bool {
        self.publisher != Link::Up || self.subscriber != Link::Up
    }

    pub fn is_gone(&self, now: Instant) -> bool {
        self.gone_at.is_some_and(|at| at <= now)
    }

    pub fn resumed(&mut self) {
        self.gone_at = None;
    }
}

impl Engine {
    /// Which connections went silent, and who is away for too long.
    pub(crate) fn away_tick(&mut self, now: Instant) {
        let connected = self.pcs.iter_mut().filter(|(_, pc)| pc.ever_connected);
        let changed: Vec<(PcId, Link)> = connected.filter_map(|(id, pc)| Some((*id, pc.heard.look(now)?))).collect();
        for (id, link) in changed {
            self.on_link(id, link, now);
        }
        let gone: Vec<Pid> = self.parts.values().filter(|p| !p.closed && p.away.is_gone(now)).map(|p| p.pid).collect();
        for pid in gone {
            self.close_participant(pid, pb::DisconnectReason::ConnectionTimeout, true);
        }
    }

    /// A connection of this shard went silent, failed or came back.
    pub(crate) fn on_link(&mut self, id: PcId, link: Link, now: Instant) {
        tracing::debug!(?id, ?link, "the network of a client");
        let sub = self.sub_by_pc.get(&id).copied();
        if link == Link::Up {
            self.send_key_frames(id, now);
        }
        match sub {
            Some(sub) if id.role() == crate::pc::PcRole::Subscriber => {
                self.relay(sub.home, Relay::SubLink { sub, link }, now);
            }
            _ => self.on_client_link(id.pid(), false, link, now),
        }
    }

    /// Home side of [`Engine::on_link`].
    pub(crate) fn on_client_link(&mut self, pid: Pid, subscriber: bool, link: Link, now: Instant) {
        let Some(p) = self.parts.get_mut(&pid).filter(|p| !p.closed) else { return };
        let was_lost = p.away.is_lost();
        *(if subscriber { &mut p.away.subscriber } else { &mut p.away.publisher }) = link;
        let is_lost = p.away.is_lost();
        if !is_lost {
            p.away.gone_at = None;
        }
        if was_lost != is_lost {
            self.tell_quality(pid);
        }
        if link == Link::Failed {
            self.wait_for_resume(pid, now);
        }
    }

    /// LiveKit: `onAnyTransportFailed`, pkg/rtc/participant.go:3049.
    fn wait_for_resume(&mut self, pid: Pid, now: Instant) {
        let Some(p) = self.parts.get_mut(&pid) else { return };
        let reason = pb::DisconnectReason::ConnectionTimeout;
        if p.one_shot {
            // there is no signal connection to come back on
            self.close_participant(pid, reason, false);
            return;
        }
        // an older client would take it for the end
        if p.protocol() > 12 {
            p.send(Resp::Leave(crate::session::leave_request(p.protocol(), reason, pb::leave_request::Action::Resume)));
        }
        p.signal.close();
        // the second connection to fail does not give more time
        p.away.gone_at.get_or_insert(now + GONE_AFTER);
    }

    /// The client missed pictures and shows none without a key frame. It asks for
    /// one itself once it has seen the gap, which takes longer.
    fn send_key_frames(&mut self, id: PcId, now: Instant) {
        let Some(s) = self.sub_by_pc.get(&id).and_then(|sub| self.subs.get(sub)) else { return };
        let pictures = s.downtracks.iter().filter(|(_, dt)| dt.meta.kind == MediaKind::Video && !dt.disabled);
        let layer = |dt: &DownTrack| dt.selector.needs_keyframe().or(dt.selector.current()).unwrap_or(0);
        let wanted: Vec<_> = pictures.map(|(track, dt)| (*track, layer(dt), dt.codec)).collect();
        for (track, layer, codec) in wanted {
            self.want_keyframe(track, layer, codec, now);
        }
    }

    /// The others hear at once that somebody is lost or back.
    fn tell_quality(&mut self, pid: Pid) {
        let Some(p) = self.parts.get(&pid).filter(|p| p.state == ParticipantState::Active) else { return };
        let room = p.room.clone();
        if let Some(info) = self.quality_info(pid) {
            self.send_quality(&room, &[(pid, info)]);
        }
    }
}
