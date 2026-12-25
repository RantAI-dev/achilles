//! An offer that gets no answer, or none that can be applied. Everything that changes later
//! waits behind it, so the client gets the offer once more, and in the end it has to start anew.

use std::time::{Duration, Instant};

use crabkit_proto as pb;
use pb::signal_response::Message as Resp;

use crate::engine::Engine;
use crate::fanout::{Relay, SubId};
use crate::pc::{Pc, PcId};
use crate::session::leave_request;
use crate::state::Pid;

/// LiveKit: `negotiationFailedTimeout`, pkg/rtc/transport.go:79. There an answer that is refused
/// ends the session at once (:2550). Here it does not: a client starts anew without a pause, so
/// one whose answers are always refused would join and leave all the time.
pub(crate) const ANSWER_WITHIN: Duration = Duration::from_secs(15);

impl Pc {
    /// The pending offer gets another id, to go out again.
    pub(crate) fn renew_offer(&mut self) {
        if let Some(pending) = &mut self.pending {
            self.offer_id += 1;
            pending.offer.id = self.offer_id;
        }
    }
}

impl Engine {
    /// The client has one more try, in the time it has.
    pub(crate) fn answer_refused(&mut self, sub: SubId, id: PcId, why: &'static str, now: Instant) {
        let Some(pc) = self.pcs.get_mut(&id) else { return };
        if pc.pending.as_mut().is_some_and(|p| p.refused.replace(why).is_none()) {
            pc.renew_offer();
            self.send_offer(sub, id, now);
        }
    }

    /// Tick: which clients had their time. It passes while the client is heard: [`crate::away`]
    /// sees a loss much later. One that never came up is not heard, and needs a good answer for it.
    pub(crate) fn offers_tick(&mut self, passed: Duration, now: Instant) {
        let mut late = Vec::new();
        for (id, pc) in &mut self.pcs {
            let Some(p) = pc.pending.as_mut().filter(|p| pc.connected || p.refused.is_some()) else { continue };
            if pc.ever_connected && !pc.heard.is_recent(now) {
                continue;
            }
            p.waited += passed;
            if p.waited >= ANSWER_WITHIN {
                p.waited = Duration::ZERO;
                late.extend(self.sub_by_pc.get(id).map(|sub| (*sub, p.refused)));
            }
        }
        for (sub, refused) in late {
            self.relay(sub.home, Relay::NoAnswer { sub, refused }, now);
        }
    }

    /// Home side: LiveKit's `IssueFullReconnect`, pkg/rtc/participant.go:4468. Its look at the
    /// last message of the client (:4534) decides only about a line in the log. While one of the
    /// connections is lost, `crate::away` decides.
    pub(crate) fn on_no_answer(&mut self, pid: Pid, refused: Option<&'static str>) {
        let Some(p) = self.parts.get(&pid).filter(|p| !p.closed && !p.away.is_lost()) else { return };
        let answer = refused.unwrap_or("none came");
        tracing::warn!(room = %p.room, sid = %p.sid, answer, "no good answer to an offer, the client has to start anew");
        let reason = pb::DisconnectReason::StateMismatch;
        p.send(Resp::Leave(leave_request(p.protocol(), reason, pb::leave_request::Action::Reconnect)));
        self.close_participant(pid, reason, false);
    }
}
