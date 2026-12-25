//! People who send no signalling message for a long time.

use super::*;
use crate::state::ParticipantState;

/// Lets `minutes` pass, second by second.
fn pass(e: &mut Engine, from: Instant, minutes: u64) {
    for second in 1..=minutes * 60 {
        e.tick(from + Duration::from_secs(second));
    }
}

fn is_there(e: &Engine, pid: Pid) -> bool {
    e.parts.get(&pid).is_some_and(|p| !p.closed)
}

#[test]
fn a_person_with_media_who_sends_no_message_stays() {
    for single_pc in [false, true] {
        let mut e = engine();
        let start = Instant::now();
        let a = join_with(&mut e, "r", "a", single_pc);
        // as when the first connection for media is up
        e.parts.get_mut(&a.pid).expect("joined").state = ParticipantState::Active;
        pass(&mut e, start, 10);
        assert!(is_there(&e, a.pid) && !a.signal.is_closed());
        let left = a.signal.take_all().into_iter().any(|m| matches!(m.into_message().message, Some(Resp::Leave(_))));
        assert!(!left);
        // and is heard as before
        e.on_signal(a.pid, pb::SignalRequest { message: Some(Req::Ping(7)) }, start + Duration::from_secs(600));
        let answered = a.signal.take_all().into_iter().any(|m| matches!(m.into_message().message, Some(Resp::Pong(_))));
        assert!(answered);
    }
}

#[test]
fn a_person_without_media_goes_after_a_minute_however_much_they_send() {
    for sends in [false, true] {
        let mut e = engine();
        let a = join(&mut e, "r", "a");
        let start = e.parts[&a.pid].created;
        let _ = a.signal.take_all();
        for second in 1..=61 {
            assert!(is_there(&e, a.pid), "gone after {second} seconds");
            let now = start + Duration::from_secs(second);
            if sends {
                e.on_signal(a.pid, pb::SignalRequest { message: Some(Req::Ping(0)) }, now);
            }
            e.tick(now);
        }
        assert!(!is_there(&e, a.pid));
        let leave = a.signal.take_all().into_iter().find_map(|m| match m.into_message().message {
            Some(Resp::Leave(l)) => Some(l),
            _ => None,
        });
        assert_eq!(leave.expect("a reason").reason, pb::DisconnectReason::JoinFailure as i32);
    }
}
