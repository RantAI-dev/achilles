//! Which offer of the server an answer belongs to (see `Pc::accept_answer`).

use str0m::media::MediaKind::Audio;

use super::wire::{DEWI, MAYA, Net, ROOM, UP, call, hears, resume, s};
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

/// The lines of `sdp` that start with `start` get another end.
fn with_other(sdp: &str, start: &str, end: &str) -> String {
    sdp.lines().map(|l| if l.starts_with(start) { format!("{start}{end}\r\n") } else { format!("{l}\r\n") }).collect()
}

#[test]
fn an_offer_waits_for_an_answer_that_fits() {
    for mut net in with_offers() {
        raka_speaks(&mut net);
        let good = net.clients[MAYA].answers.last().expect("an answer").clone();
        let earlier = net.clients[MAYA].answers.iter().rev().nth(1).expect("another answer").sdp.clone();
        let last = good.sdp.rfind("a=mid:").expect("a section");
        let first = good.sdp.find("a=mid:").expect("a section");
        let mid = |at: usize| good.sdp[at..].lines().next().expect("a line");
        let same_mid_twice = format!("{}{}{}", &good.sdp[..last], mid(first), &good.sdp[last + mid(last).len()..]);
        let mut parts: Vec<&str> = good.sdp.split_inclusive("\r\nm=").collect();
        parts.swap(1, 2);
        let group = good.sdp.lines().find(|l| l.starts_with("a=group:BUNDLE")).expect("a group");
        let mut mids: Vec<&str> = group.split(' ').collect();
        mids.swap(1, 2);
        let other_order = parts.concat().replace(group, &mids.join(" "));
        for (what, sdp) in [
            ("nothing", String::new()),
            ("no description", "hello".into()),
            ("a section less", earlier),
            ("no credentials", with_other(&good.sdp, "a=ice-ufrag:", "").replace("a=ice-ufrag:\r\n", "")),
            ("new credentials", with_other(&good.sdp, "a=ice-ufrag:", "other")),
            ("a section twice", same_mid_twice),
            ("another order", other_order),
            ("an unknown section", format!("{}a=mid:other{}", &good.sdp[..last], &good.sdp[last + mid(last).len()..])),
        ] {
            assert_ne!(sdp, good.sdp, "{what}");
            net.signal(MAYA, Req::Answer(pb::SessionDescription { sdp, ..good.clone() }));
            let is_waiting =
                |e: &Engine| e.pcs.values().any(|pc| pc.pending.as_ref().is_some_and(|p| p.offer.id == good.id));
            net.settle();
            assert!(net.engines.iter().any(is_waiting), "{what}: the offer still waits");
        }
        answer(&mut net, 0);
        assert_hears_raka(&mut net);
    }
}
