//! Which offer of the server an answer belongs to (see `Pc::accept_answer`).

use str0m::media::MediaKind::Audio;

use super::wire::{DEWI, DOWN, MAYA, Net, ROOM, UP, call, hears, resume, s};
use super::*;

/// Those the server makes offers to.
fn with_offers() -> [Net; 2] {
    [call(Net::new()), call(Net::two_shards())]
}

/// Raka joins and speaks. Maya got the offer for it and has not answered yet.
fn raka_speaks(net: &mut Net) {
    net.clients[MAYA].keeps_answers = true;
    let raka = net.join(ROOM, "raka");
    let before = net.clients[MAYA].answers.len();
    net.publish(raka, Audio);
    net.talk(s(1.0));
    assert_eq!(net.clients[MAYA].answers.len(), before + 1, "one offer");
}

/// Maya sends her answer to the offer with this place among all she got, from the last one.
fn answer(net: &mut Net, from_last: usize) {
    let answers = &net.clients[MAYA].answers;
    let answer = answers[answers.len() - 1 - from_last].clone();
    net.signal(MAYA, Req::Answer(answer));
    net.settle();
}

/// Maya hears Raka, with nobody else speaking, long after all that went before.
fn assert_hears_raka(net: &mut Net) {
    net.talk(s(30.0));
    net.cut(DEWI, &[UP], true);
    net.pass(s(0.5));
    let since = net.now;
    net.talk(s(2.0));
    assert!(hears(net, MAYA, since)[0], "Raka is not heard");
}

#[test]
fn an_answer_to_an_earlier_offer_leaves_the_next_one() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        answer(&mut net, 1);
        answer(&mut net, 0);
        assert_hears_raka(&mut net);
    }
}

/// The offer went out again after the resume, under a new id, and the client answered both.
#[test]
fn a_second_answer_to_one_offer_leaves_the_ice_restart() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        resume(&mut net);
        net.settle();
        let ids: Vec<u32> = net.clients[MAYA].answers.iter().rev().take(2).map(|a| a.id).collect();
        assert_eq!(ids[0], ids[1] + 1, "the same offer again");
        answer(&mut net, 1);
        net.pass(s(0.2));
        // the third is the one of the ICE restart
        assert_eq!(net.clients[MAYA].answers.last().map(|a| a.id), Some(ids[0] + 1));
        answer(&mut net, 1);
        answer(&mut net, 0);
        net.clients[MAYA].keeps_answers = false;
        assert_hears_raka(&mut net);
    }
}

/// A client that does not number its answers.
#[test]
fn an_answer_without_an_id_is_for_the_offer_that_waits() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        net.clients[MAYA].answers.last_mut().expect("an answer").id = 0;
        answer(&mut net, 0);
        assert_hears_raka(&mut net);
    }
}

/// The same client, whose offer went out again after a resume. Its second answer has the credentials
/// of before, so it is none to the ICE restart, which goes out once more.
#[test]
fn an_answer_without_an_id_does_not_end_the_ice_restart() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        resume(&mut net);
        net.settle();
        for from_last in [1, 1, 1, 0] {
            net.clients[MAYA].answers.iter_mut().for_each(|a| a.id = 0);
            answer(&mut net, from_last);
            net.pass(s(0.2));
        }
        assert_eq!(waiting(&net), None);
        net.clients[MAYA].keeps_answers = false;
        assert_hears_raka(&mut net);
        assert!(!has_to_start_anew(&net));
    }
}

/// The lines of `sdp` that start with `start` get another end.
fn with_other(sdp: &str, start: &str, end: &str) -> String {
    sdp.lines().map(|l| if l.starts_with(start) { format!("{start}{end}\r\n") } else { format!("{l}\r\n") }).collect()
}

/// `good`, the answer to the last offer, made wrong in several ways.
fn wrong(good: &str, earlier: &str) -> [(&'static str, String); 8] {
    let last = good.rfind("a=mid:").expect("a section");
    let first = good.find("a=mid:").expect("a section");
    let mid = |at: usize| good[at..].lines().next().expect("a line");
    let same_mid_twice = format!("{}{}{}", &good[..last], mid(first), &good[last + mid(last).len()..]);
    let mut parts: Vec<&str> = good.split_inclusive("\r\nm=").collect();
    parts.swap(1, 2);
    let group = good.lines().find(|l| l.starts_with("a=group:BUNDLE")).expect("a group");
    let mut mids: Vec<&str> = group.split(' ').collect();
    mids.swap(1, 2);
    [
        ("nothing", String::new()),
        ("no description", "hello".into()),
        ("a section less", earlier.into()),
        ("no credentials", with_other(good, "a=ice-ufrag:", "").replace("a=ice-ufrag:\r\n", "")),
        ("new credentials", with_other(good, "a=ice-ufrag:", "other")),
        ("a section twice", same_mid_twice),
        ("another order", parts.concat().replace(group, &mids.join(" "))),
        ("an unknown section", format!("{}a=mid:other{}", &good[..last], &good[last + mid(last).len()..])),
    ]
}

/// Maya answers the last offer, but not well.
fn answer_wrong(net: &mut Net) {
    let last = net.clients[MAYA].answers.last().expect("an answer").clone();
    net.signal(MAYA, Req::Answer(pb::SessionDescription { sdp: "hello".into(), ..last }));
    net.settle();
}

fn last_id(net: &Net) -> u32 {
    net.clients[MAYA].answers.last().expect("an answer").id
}

/// The offer of a connection that waits for an answer.
fn waiting(net: &Net) -> Option<u32> {
    net.engines.iter().flat_map(|e| e.pcs.values()).find_map(|pc| Some(pc.pending.as_ref()?.offer.id))
}

/// How much of the time for that answer has passed.
fn waited(net: &Net) -> Duration {
    let waited = net.engines.iter().flat_map(|e| e.pcs.values()).find_map(|pc| Some(pc.pending.as_ref()?.waited));
    waited.expect("an offer")
}

/// Maya has to start anew: her client is told, and her session is over.
fn has_to_start_anew(net: &Net) -> bool {
    let actions: Vec<_> = net.clients[MAYA].leaves.iter().map(|(_, l)| (l.action(), l.reason())).collect();
    let is_told = actions == [(pb::leave_request::Action::Reconnect, pb::DisconnectReason::StateMismatch)];
    assert_eq!((net.is_there(MAYA), net.clients[MAYA].closed.is_some()), (!is_told, is_told), "{actions:?}");
    is_told
}

/// The offer comes once more, and the client answers it well. What changed meanwhile comes too.
#[test]
fn an_offer_waits_for_an_answer_that_fits() {
    for case in 0..8 {
        // half of them over two shards
        let mut net = call(if case % 2 == 0 { Net::new() } else { Net::two_shards() });
        raka_speaks(&mut net);
        let good = net.clients[MAYA].answers.last().expect("an answer").clone();
        let earlier = net.clients[MAYA].answers.iter().rev().nth(1).expect("another answer").sdp.clone();
        let (what, sdp) = wrong(&good.sdp, &earlier)[case].clone();
        assert_ne!(sdp, good.sdp, "{what}");
        net.signal(MAYA, Req::Answer(pb::SessionDescription { sdp, ..good.clone() }));
        net.settle();
        assert_eq!((last_id(&net), waiting(&net)), (good.id + 1, Some(good.id + 1)), "{what}: the offer again");
        answer(&mut net, 0);
        assert_eq!((waiting(&net), has_to_start_anew(&net)), (None, false), "{what}");
    }
}

#[test]
fn what_changes_while_an_answer_is_missing_comes_after_it() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        let budi = net.join(ROOM, "budi");
        net.publish(budi, Audio);
        answer_wrong(&mut net);
        net.talk(s(1.0));
        answer(&mut net, 0);
        net.clients[MAYA].keeps_answers = false;
        // the offer for Budi came with the answer
        answer(&mut net, 0);
        net.talk(s(1.0));
        for silent in [DEWI, budi - 1] {
            net.cut(silent, &[UP], true);
        }
        net.pass(s(0.5));
        let since = net.now;
        net.talk(s(2.0));
        assert!(hears(&net, MAYA, since)[0], "Budi is not heard");
        assert!(!has_to_start_anew(&net));
    }
}

/// Maya answers wrong `count` times, in the six seconds after the offer. Only the first of them
/// brings the offer once more.
fn answers_wrong(net: &mut Net, count: u32) {
    let id = last_id(net);
    for n in 0..3 {
        net.talk(s(2.0));
        if n < count {
            answer_wrong(net);
        }
        // an answer to another offer is not one of them
        net.signal(MAYA, Req::Answer(pb::SessionDescription { id: id + 7, ..Default::default() }));
    }
    assert_eq!(last_id(net), id + count.min(1));
}

/// The time is the same without an answer and with wrong ones, and with the second try.
#[test]
fn a_client_without_a_good_answer_for_15_seconds_starts_anew() {
    for wrong in 0..3 {
        for mut net in with_offers() {
            raka_speaks(&mut net);
            answers_wrong(&mut net, wrong);
            net.talk(s(7.5));
            assert!(!has_to_start_anew(&net), "earlier than LiveKit, {wrong} wrong");
            net.talk(s(1.0));
            assert!(has_to_start_anew(&net), "{wrong} wrong");
        }
    }
}

#[test]
fn a_good_answer_just_before_the_end_is_in_time() {
    for wrong in 0..3 {
        for mut net in with_offers() {
            raka_speaks(&mut net);
            answers_wrong(&mut net, wrong);
            net.talk(s(7.5));
            net.clients[MAYA].keeps_answers = false;
            answer(&mut net, 0);
            assert_hears_raka(&mut net);
            assert!(!has_to_start_anew(&net), "{wrong} wrong");
        }
    }
}

/// The connection that receives is lost for 13.5 s and comes back by itself. The client has the rest
/// of its time, which is over 6 s after the last packet at the latest.
#[test]
fn the_time_for_an_answer_stands_still_while_the_connection_is_lost() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        net.cut(MAYA, &[DOWN], true);
        net.talk(s(13.5));
        net.cut(MAYA, &[DOWN], false);
        net.talk(s(7.0));
        assert!(!has_to_start_anew(&net));
        net.talk(s(4.0));
        assert!(has_to_start_anew(&net));
    }
}

/// The network goes away 5.5 s after the offer. The client resumes, as without an offer.
#[test]
fn a_client_that_is_lost_while_it_owes_an_answer_can_resume() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        net.talk(s(4.5));
        net.lose(MAYA);
        net.talk(s(10.5));
        assert!(net.is_there(MAYA), "ended while the network was gone");
        net.restore(MAYA);
        resume(&mut net);
        net.settle();
        net.clients[MAYA].keeps_answers = false;
        answer(&mut net, 0);
        assert_hears_raka(&mut net);
        assert!(!has_to_start_anew(&net));
    }
}

/// A computer sleeps for 12 s, from 3 s after the offer on, and answers 5 s after it woke up. The
/// time stands still from 6 s after its last packet on. Were it to go on, it would be over while the
/// computer sleeps, and start again because the connection is lost.
#[test]
fn a_client_that_slept_has_time_left_for_its_answer() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        net.talk(s(2.0));
        net.lose(MAYA);
        net.talk(s(11.5));
        assert!(waited(&net) < s(9.5), "the time went on: {:?}", waited(&net));
        net.talk(s(0.5));
        net.restore(MAYA);
        net.talk(s(5.0));
        assert!(!has_to_start_anew(&net));
        net.clients[MAYA].keeps_answers = false;
        answer(&mut net, 0);
        assert_hears_raka(&mut net);
        assert!(!has_to_start_anew(&net));
    }
}

/// All that comes from a browser that only listens is a check, every 4 to 6 s (RFC 7675, section
/// 5.1). Its time is as long as that of the others.
#[test]
fn a_client_that_only_listens_has_the_same_time() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        net.cut(MAYA, &[DOWN], true);
        for wait in [6.0, 4.0] {
            net.talk(s(wait));
            let now = net.now;
            let mut pcs = net.engines.iter_mut().flat_map(|e| e.pcs.values_mut());
            pcs.find(|pc| pc.pending.is_some()).expect("an offer").heard.check(now);
        }
        net.talk(s(3.5));
        assert!(!has_to_start_anew(&net));
        net.talk(s(1.0));
        assert!(has_to_start_anew(&net));
    }
}

/// After a resume the client has all its time and both tries.
#[test]
fn a_client_that_was_away_has_its_time_after_the_resume() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        answer_wrong(&mut net);
        net.lose(MAYA);
        net.talk(s(18.0));
        net.restore(MAYA);
        resume(&mut net);
        net.talk(s(1.0));
        let id = last_id(&net);
        answer_wrong(&mut net);
        assert_eq!(last_id(&net), id + 1, "the offer again");
        net.talk(s(13.0));
        let is_told_to_start = |l: &pb::LeaveRequest| l.action() == pb::leave_request::Action::Reconnect;
        assert!(net.is_there(MAYA) && !net.clients[MAYA].leaves.iter().any(|(_, l)| is_told_to_start(l)));
        net.clients[MAYA].keeps_answers = false;
        answer(&mut net, 0);
        assert_hears_raka(&mut net);
    }
}

/// The connection that receives is well and its client owes an answer, but the one that sends is
/// lost: the rules for a lost connection decide.
#[test]
fn a_client_with_a_lost_connection_is_not_told_to_start_anew() {
    for mut net in with_offers() {
        net.clients[MAYA].keeps_answers = true;
        net.cut(MAYA, &[UP], true);
        net.talk(s(1.0));
        raka_speaks(&mut net);
        net.talk(s(14.5));
        assert!(net.is_there(MAYA) && net.clients[MAYA].leaves.is_empty());
        net.talk(s(6.5));
        let actions: Vec<_> = net.clients[MAYA].leaves.iter().map(|(_, l)| l.action()).collect();
        assert_eq!((actions, net.is_there(MAYA)), (vec![pb::leave_request::Action::Resume], false));
    }
}

/// Every answer of Maya is wrong, from the first on, and she joins again as soon as she is told.
#[test]
fn a_client_whose_answers_are_all_wrong_does_not_join_all_the_time() {
    for mut net in with_offers() {
        for _ in 0..3 {
            let (who, start, mut answered) = (net.join(ROOM, "maya"), net.now, 0);
            net.clients[who].keeps_answers = true;
            while net.clients[who].leaves.is_empty() {
                assert!(net.now - start < s(16.0), "nothing ends the session");
                net.pass(s(0.1));
                while let Some(good) = net.clients[who].answers.get(answered).cloned() {
                    net.signal(who, Req::Answer(pb::SessionDescription { sdp: "hello".into(), ..good }));
                    answered += 1;
                }
            }
            assert_eq!(net.clients[who].leaves[0].1.action(), pb::leave_request::Action::Reconnect);
            assert!(net.now - start > s(14.8) && answered == 2, "{:?}, {answered} answers", net.now - start);
        }
    }
}
