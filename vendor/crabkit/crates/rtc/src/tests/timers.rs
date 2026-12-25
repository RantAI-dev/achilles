//! The list of when each connection next wants a timeout.

use super::wire::{nets, s};
use super::*;
use crate::pc::PcId;

/// The entries of connection `id`.
fn entries(e: &Engine, id: PcId) -> Vec<Instant> {
    e.timers.iter().filter(|(_, pc)| *pc == id).map(|(t, _)| *t).collect()
}

/// A connection that has started: it waits for the client's checks. Before its first offer it
/// waits for nothing.
fn started(e: &mut Engine) -> (crate::session::Joined, PcId) {
    let j = join_with(e, "r", "a", true);
    let pc = e.parts[&j.pid].publisher;
    assert_eq!(entries(e, pc).len(), 0);
    answer_to(e, &j, None, RED_OFFER);
    assert_eq!(entries(e, pc).len(), 1);
    (j, pc)
}

/// Each connection has the one entry it recorded, and there are no others.
fn assert_one_entry_each(e: &Engine) {
    for (id, pc) in &e.pcs {
        assert_eq!(entries(e, *id), pc.next_timeout.into_iter().collect::<Vec<_>>());
    }
    assert!(e.timers.iter().all(|(_, id)| e.pcs.contains_key(id)), "an entry of a connection that is gone");
}

#[test]
fn a_connection_that_is_gone_has_no_entry() {
    let mut e = engine();
    for n in 0..20 {
        let j = join(&mut e, "r", &format!("p{n}"));
        answer_to(&mut e, &j, None, RED_OFFER);
        assert_one_entry_each(&e);
        assert!(!e.timers.is_empty());
        let leave = pb::SignalRequest { message: Some(Req::Leave(Default::default())) };
        e.on_signal(j.pid, leave, Instant::now());
        assert_one_entry_each(&e);
    }
    assert!(e.pcs.is_empty() && e.timers.is_empty(), "{} connections, {} entries", e.pcs.len(), e.timers.len());
}

#[test]
fn a_connection_has_one_entry_however_often_its_time_changes() {
    let mut e = engine();
    let (_, pc) = started(&mut e);
    let mut times = std::collections::HashSet::new();
    for _ in 0..200 {
        let Some(now) = e.next_deadline() else { break };
        times.insert(now);
        e.on_timeout(now);
        assert_one_entry_each(&e);
    }
    assert!(times.len() > 10, "the time changed {} times", times.len());
    assert!(entries(&e, pc).len() <= 1);
}

#[test]
fn a_connection_that_waits_for_nothing_has_no_entry() {
    let mut e = engine();
    let (a, pc) = started(&mut e);
    // ended, and still there
    e.pcs.get_mut(&pc).unwrap().rtc.disconnect();
    e.parts.get_mut(&a.pid).unwrap().closed = true;
    let mut now = Instant::now();
    for _ in 0..10 {
        now += Duration::from_secs(1);
        e.mark_dirty(pc);
        e.on_timeout(now);
    }
    assert!(!e.pcs[&pc].rtc.is_alive());
    assert_eq!((entries(&e, pc).len(), e.pcs[&pc].next_timeout, e.next_deadline()), (0, None, None));
}

/// A connection may want the instant again at which its timeout was just due.
#[test]
fn a_timeout_is_set_again_for_the_same_instant() {
    let mut e = engine();
    let (_, pc) = started(&mut e);
    let at = e.next_deadline().expect("a timeout");
    assert_eq!(e.take_due(at), Some(pc));
    assert_eq!((e.take_due(at), entries(&e, pc).len()), (None, 0), "due once");
    e.set_timer(pc, Some(at));
    assert_eq!(e.take_due(at), Some(pc), "and due again");
}

/// The pacer may fill the line with a burst every 5 ms, which takes two rounds. The estimator looks 40
/// times a second. Nothing asks more often, also when nobody reports and a round trip takes no time.
#[test]
fn the_timer_loop_rests_when_a_call_is_quiet() {
    for mut net in nets() {
        for second in 0..3 {
            let rounds = net.rounds(s(1.0));
            assert!(!rounds.is_empty());
            assert!(rounds.iter().all(|(_, [paced, other])| *paced < 450 && *other < 100), "second {second}: {rounds:?}");
        }
    }
}
