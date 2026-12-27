//! What happens to a person whose network goes away (see `crate::away`).

use str0m::media::MediaKind::Audio;

use super::wire::{DEWI, DOWN, MAYA, Net, ROOM, UP, call, hears, join_params, nets, resume, s};
use super::*;
use crate::away::{FAILED_AFTER, GONE_AFTER, SILENT_AFTER};
use crate::session::JoinError;

const LOST: pb::ConnectionQuality = pb::ConnectionQuality::Lost;

/// Those with a connection for each direction.
fn with_two_connections() -> [Net; 2] {
    [call(Net::new()), call(Net::two_shards())]
}

/// What the client is told of Maya from `since` on, without repetitions.
fn told_of_maya(net: &Net, who: usize, since: Instant) -> Vec<(Duration, pb::ConnectionQuality)> {
    let sid = &net.clients[MAYA].joined.sid;
    let mut told: Vec<_> =
        net.clients[who].quality.iter().filter(|(at, of, _)| *at >= since && of == sid).map(|(at, _, q)| (*at - since, *q)).collect();
    told.dedup_by_key(|(_, q)| *q);
    told
}

/// `at` is `wait` after the loss: a little earlier, since the last packet came before it, or as
/// much later as it takes to notice.
fn assert_about(at: Duration, wait: Duration) {
    assert!(at + s(0.05) >= wait && at < wait + s(0.25), "{at:?} instead of {wait:?}");
}

/// How long after `start` Maya is removed.
fn until_gone(net: &mut Net, start: Instant) -> Duration {
    while net.is_there(MAYA) {
        net.pass(s(0.04));
        assert!(net.now - start < s(60.0), "nothing ends the session");
    }
    net.now - start
}

fn sids(net: &Net) -> (Vec<String>, Vec<String>) {
    let p = &net.engines[0].parts[&net.clients[MAYA].joined.pid];
    let sid = |k: &TrackKey| net.engines[0].tracks[k].info.sid.clone();
    ([vec![p.sid.clone()], p.published.iter().map(sid).collect()].concat(), p.subscribed.iter().map(sid).collect())
}

/// The person is back: the same one, with the same tracks and subscriptions, seen and heard in
/// both directions. Those who `missed` pictures start with a key frame, and nobody in these
/// tests asks for one.
fn assert_back(net: &mut Net, before: &(Vec<String>, Vec<String>), since: Instant, missed: &[usize]) {
    net.talk(s(2.0));
    assert_eq!(&sids(net), before);
    assert_eq!((hears(net, DEWI, since), hears(net, MAYA, since)), ([true; 2], [true; 2]));
    for &who in missed {
        assert!(net.clients[who].got.iter().any(|g| g.at >= since && g.is_key()), "client {who} has no key frame");
    }
    // and nothing is left of the loss
    let later = net.now;
    net.pass(FAILED_AFTER + GONE_AFTER + s(1.0));
    assert!(net.is_there(MAYA));
    assert!(told_of_maya(net, DEWI, later).iter().all(|(_, q)| *q != LOST));
    let told = told_of_maya(net, DEWI, since);
    assert!(told.iter().skip_while(|(_, q)| *q == LOST).all(|(_, q)| *q != LOST), "back and lost again: {told:?}");
    assert!(net.clients[MAYA].closed.is_none());
}

/// Maya's network is gone for `time`, then it is back.
fn lose_for(net: &mut Net, time: Duration) -> Instant {
    let start = net.now;
    net.lose(MAYA);
    net.talk(time);
    net.restore(MAYA);
    start
}

#[test]
fn three_seconds_change_nothing() {
    for mut net in nets() {
        let before = sids(&net);
        let start = lose_for(&mut net, s(3.0));
        net.talk(s(6.0));
        assert_eq!((hears(&net, DEWI, net.now - s(0.5)), hears(&net, MAYA, net.now - s(0.5))), ([true; 2], [true; 2]));
        assert_eq!(sids(&net), before);
        assert!(told_of_maya(&net, DEWI, start).iter().all(|(_, q)| *q != LOST));
        assert!(net.clients[MAYA].closed.is_none() && net.clients[MAYA].leaves.is_empty());
    }
}

/// The ICE agent has given the connection up meanwhile, the client has not.
#[test]
fn a_connection_that_answers_again_goes_on_by_itself() {
    for time in [14.0, 16.0] {
        for mut net in nets() {
            let before = sids(&net);
            let start = lose_for(&mut net, s(time));
            let back = net.now;
            assert_back(&mut net, &before, back, &[DEWI, MAYA]);
            assert!(net.clients[MAYA].leaves.is_empty());
            let told = told_of_maya(&net, DEWI, start);
            let lost = told.iter().position(|(_, q)| *q == LOST).expect("the others are told");
            assert_about(told[lost].0, SILENT_AFTER);
            assert!(told[lost + 1].0 < s(time + 3.0), "{told:?}");
        }
    }
}

#[test]
fn a_resume_brings_the_person_back_until_the_end() {
    for time in [14.0, 16.0, 17.0, 18.0, 21.5] {
        for mut net in nets() {
            let before = sids(&net);
            lose_for(&mut net, s(time));
            let back = net.now;
            resume(&mut net);
            assert_back(&mut net, &before, back, &[DEWI, MAYA]);
        }
    }
}

#[test]
fn a_person_who_stays_away_is_told_to_resume_and_then_removed() {
    for mut net in nets() {
        let start = net.now;
        net.lose(MAYA);
        // the messages it can not get are looked at here
        net.clients[MAYA].is_mute = false;
        net.talk(FAILED_AFTER - s(0.1));
        assert!(net.clients[MAYA].closed.is_none());
        net.engines[0].events.clear();
        net.talk(s(0.5));
        let (at, leave) = net.clients[MAYA].leaves.pop().expect("a leave");
        assert_about(at - start, FAILED_AFTER);
        assert_eq!((leave.action(), leave.reason()), (pb::leave_request::Action::Resume, pb::DisconnectReason::ConnectionTimeout));
        assert_about(net.clients[MAYA].closed.expect("closed") - start, FAILED_AFTER);
        let gone = until_gone(&mut net, start);
        assert_about(gone, FAILED_AFTER + GONE_AFTER);
        assert!(gone > s(21.7), "earlier than LiveKit, by a measurement");
        net.talk(s(1.0));
        let seen = &net.clients[DEWI].others["maya"];
        assert_eq!((seen.state(), seen.disconnect_reason()), (pb::participant_info::State::Disconnected, pb::DisconnectReason::ConnectionTimeout));
        let left: Vec<_> = net.engines[0].events.iter().filter_map(|e| match e {
            crate::engine::ServiceEvent::Webhook(w) if w.participant.is_some() && w.track.is_none() => Some(w),
            _ => None,
        }).collect();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].event, "participant_left");
        assert_eq!(left[0].participant.as_ref().expect("who").disconnect_reason(), pb::DisconnectReason::ConnectionTimeout);
        net.talk(s(2.0));
        net.restore(MAYA);
        assert!(matches!(net.resume(MAYA, ROOM, "maya"), Err(JoinError::StateMismatch(l)) if l.action() == pb::leave_request::Action::Reconnect));
    }
}

/// Each of the two connections alone, with the other one well.
#[test]
fn one_connection_is_enough_to_be_away() {
    for (way, missed) in [(UP, [DEWI]), (DOWN, [MAYA])] {
        for mut net in with_two_connections() {
            let (start, before) = (net.now, sids(&net));
            net.cut(MAYA, &[way], true);
            net.talk(s(14.0));
            assert!(told_of_maya(&net, DEWI, start).iter().any(|(at, q)| *q == LOST && *at < SILENT_AFTER + s(0.25)));
            net.cut(MAYA, &[way], false);
            let back = net.now;
            assert_back(&mut net, &before, back, &missed);

            net.cut(MAYA, &[way], true);
            net.talk(FAILED_AFTER + s(0.5));
            assert!(net.is_there(MAYA) && net.clients[MAYA].closed.is_some());
            net.cut(MAYA, &[way], false);
            let back = net.now;
            resume(&mut net);
            assert_back(&mut net, &before, back, &missed);

            net.cut(MAYA, &[way], true);
            net.talk(FAILED_AFTER + GONE_AFTER + s(0.5));
            assert!(!net.is_there(MAYA));
        }
    }
}

/// The second connection to fail gives no more time than the first.
#[test]
fn the_first_connection_to_fail_decides_when_the_person_goes() {
    for (first, second) in [(UP, DOWN), (DOWN, UP)] {
        for mut net in with_two_connections() {
            let start = net.now;
            net.cut(MAYA, &[first], true);
            net.talk(s(3.0));
            net.cut(MAYA, &[second], true);
            assert_about(until_gone(&mut net, start), FAILED_AFTER + GONE_AFTER);
        }
    }
}

/// The first connection to fail comes back while the other one is silent: the person goes only
/// when that one has failed too.
#[test]
fn a_silent_connection_has_its_own_time_after_the_failed_one_is_back() {
    for (first, second) in [(UP, DOWN), (DOWN, UP)] {
        for mut net in with_two_connections() {
            let before = sids(&net);
            for comes_back in [true, false] {
                net.cut(MAYA, &[first], true);
                net.talk(s(9.0));
                let start = net.now;
                net.cut(MAYA, &[second], true);
                net.talk(s(8.5));
                let p = &net.engines[0].parts[&net.clients[MAYA].joined.pid];
                assert!(p.signal.is_closed(), "the first one has failed");
                net.cut(MAYA, &[first], false);
                if comes_back {
                    net.talk(s(7.0));
                    net.cut(MAYA, &[second], false);
                    let back = net.now;
                    resume(&mut net);
                    assert_back(&mut net, &before, back, &[]);
                } else {
                    assert_about(until_gone(&mut net, start), FAILED_AFTER + GONE_AFTER);
                }
            }
        }
    }
}

/// The connection that comes back is not the one that failed: no more time.
#[test]
fn a_failed_connection_gets_no_time_from_the_other_one() {
    for (first, second) in [(UP, DOWN), (DOWN, UP)] {
        for mut net in with_two_connections() {
            let start = net.now;
            net.cut(MAYA, &[first], true);
            net.talk(s(6.0));
            net.cut(MAYA, &[second], true);
            net.talk(s(12.0));
            net.cut(MAYA, &[second], false);
            assert_about(until_gone(&mut net, start), FAILED_AFTER + GONE_AFTER);
        }
    }
}

/// The new signal connection comes before the server hears that the old one is closed, or after.
#[test]
fn the_old_signal_connection_ends_nobody() {
    for closed_first in [true, false] {
        for time in [14.0, 18.0] {
            for mut net in nets() {
                let before = sids(&net);
                let old = net.clients[MAYA].joined.signal.clone();
                lose_for(&mut net, s(time));
                let back = net.now;
                if closed_first {
                    net.close_signal(MAYA, &old);
                    net.talk(s(0.5));
                    resume(&mut net);
                } else {
                    resume(&mut net);
                    net.talk(s(0.5));
                    net.close_signal(MAYA, &old);
                }
                assert_back(&mut net, &before, back, &[DEWI, MAYA]);
            }
        }
    }
}

/// The signal connection was closed first: that does not make the time longer.
#[test]
fn without_a_signal_connection_the_time_is_the_same() {
    for mut net in nets() {
        let old = net.clients[MAYA].joined.signal.clone();
        net.lose(MAYA);
        net.close_signal(MAYA, &old);
        net.talk(FAILED_AFTER + GONE_AFTER - s(0.1));
        assert!(net.is_there(MAYA));
        net.talk(s(0.4));
        assert!(!net.is_there(MAYA));
    }
}

/// A resume over signalling only, as with a firewall that lets no media through, or that of one
/// connection.
#[test]
fn a_resume_that_no_connection_follows_does_not_last() {
    let check = |mut net: Net, ways: &[usize]| {
        net.cut(MAYA, ways, true);
        net.talk(s(18.0));
        let resumed = net.now;
        net.resume(MAYA, ROOM, "maya").expect("resumed");
        net.talk(FAILED_AFTER - s(0.1));
        assert!(net.clients[MAYA].closed.is_none());
        net.talk(s(0.4));
        assert_about(net.clients[MAYA].closed.expect("closed again") - resumed, FAILED_AFTER);
        assert!(net.is_there(MAYA));
        net.talk(GONE_AFTER);
        assert!(!net.is_there(MAYA));
    };
    check(call(Net::single_pc()), &[UP]);
    for ways in [&[UP][..], &[DOWN], &[UP, DOWN]] {
        for net in with_two_connections() {
            check(net, ways);
        }
    }
}

/// The connection is back in the last seconds and no resume follows. That stops the clock, and the
/// person stays as long as the media goes on.
#[test]
fn a_connection_that_comes_back_late_needs_no_resume() {
    for mut net in nets() {
        lose_for(&mut net, s(19.0));
        net.clients[MAYA].is_mute = true;
        net.talk(s(60.0));
        assert!(net.is_there(MAYA));
        let start = net.now;
        net.lose(MAYA);
        assert_about(until_gone(&mut net, start), FAILED_AFTER + GONE_AFTER);
    }
}

/// Short losses do not add up, and only the client stops the clock.
#[test]
fn every_loss_has_its_own_time() {
    for mut net in nets() {
        for _ in 0..3 {
            lose_for(&mut net, s(14.0));
            net.talk(s(3.0));
        }
        assert!(net.is_there(MAYA) && net.clients[MAYA].leaves.is_empty());
        let start = net.now;
        net.lose(MAYA);
        assert_about(until_gone(&mut net, start), FAILED_AFTER + GONE_AFTER);
    }
}

/// Packets with the address of the client, and a check without its signature, are not the client.
#[test]
fn a_stranger_does_not_keep_the_place() {
    for mut net in nets() {
        let ufrags: Vec<Vec<String>> = net.engines.iter().map(|e| e.pcs.values().map(|pc| pc.ufrag.clone()).collect()).collect();
        let start = net.now;
        // her signal connection goes on
        net.cut(MAYA, &[UP, DOWN], true);
        while net.is_there(MAYA) {
            net.talk(s(0.5));
            for way in [UP, DOWN] {
                net.forge(MAYA, way, &[0x80, 111, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0xf8]);
                for ufrag in ufrags.iter().flatten() {
                    net.forge(MAYA, way, &unsigned_check(ufrag));
                }
            }
            assert!(net.now - start < FAILED_AFTER + GONE_AFTER + s(6.5), "kept for a stranger");
        }
    }
}

#[test]
fn a_stranger_brings_nobody_back() {
    for mut net in nets() {
        let start = net.now;
        net.cut(MAYA, &[UP, DOWN], true);
        net.talk(s(11.0));
        for way in [UP, DOWN] {
            net.forge(MAYA, way, &[0x80, 111, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0xf8]);
        }
        net.talk(s(1.0));
        let told = told_of_maya(&net, DEWI, start);
        assert_eq!(told.last().map(|(_, q)| *q), Some(LOST));
        assert_eq!(told.iter().filter(|(_, q)| *q == LOST).count(), 1, "{told:?}");
    }
}

fn unsigned_check(ufrag: &str) -> Vec<u8> {
    let mut name = format!("{ufrag}:abcd").into_bytes();
    let len = name.len() as u16;
    name.resize(name.len().next_multiple_of(4), 0);
    let mut check = vec![0, 1];
    check.extend((name.len() as u16 + 4 + 8 + 24).to_be_bytes());
    check.extend([0x21, 0x12, 0xa4, 0x42, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    check.extend([&[0, 6][..], &len.to_be_bytes(), &name].concat());
    check.extend([0, 0x24, 0, 4, 0, 0, 1, 0]); // PRIORITY
    check.extend([&[0, 8, 0, 20][..], &[7; 20]].concat()); // a MESSAGE-INTEGRITY that is wrong
    check
}

#[test]
fn a_person_who_is_away_has_a_place_in_a_full_room() {
    for mut net in nets() {
        net.engines[0].rooms.get_mut(ROOM).expect("room").info.max_participants = 2;
        let now = net.now;
        let start = now;
        let third = |net: &mut Net| {
            let now = net.now;
            net.engines[0].join(join_params(ROOM, "raka", 16), now).map(|_| ())
        };
        net.lose(MAYA);
        for at in [11.0, 16.0, 18.0, 21.5] {
            let wait = s(at) - (net.now - start);
            net.talk(wait);
            assert!(matches!(third(&mut net), Err(JoinError::MaxParticipants)), "at {at}");
            assert_eq!(net.engines[0].stats().participants, 2);
        }
        net.talk(s(1.0));
        assert!(third(&mut net).is_ok());
    }
}

/// Whoever ends the session of a person who is away ends it at once and for good.
#[test]
fn an_end_on_purpose_does_not_wait() {
    type End = fn(&mut Net);
    let leave: End = |net| net.signal(MAYA, Req::Leave(Default::default()));
    let remove: End = |net| net.engines[0].remove_participant(ROOM, "maya", net.now).expect("removed");
    let end: End = |net| assert!(net.engines[0].close_room(ROOM, pb::DisconnectReason::RoomDeleted));
    for end in [leave, remove, end] {
        for time in [12.0, 19.0] {
            for mut net in nets() {
                net.lose(MAYA);
                net.talk(s(time));
                assert!(net.is_there(MAYA));
                end(&mut net);
                assert!(!net.is_there(MAYA));
                net.pass(GONE_AFTER);
            }
        }
    }
}

/// Somebody whose signal connection is closed stays with the media, and can still be removed. Then
/// nothing they send is passed on, and they receive nothing.
#[test]
fn a_person_with_media_and_no_signal_connection_can_be_removed() {
    for mut net in nets() {
        let signal = net.clients[MAYA].joined.signal.clone();
        net.close_signal(MAYA, &signal);
        net.clients[MAYA].is_mute = true;
        net.talk(s(40.0));
        let since = net.now - s(0.5);
        assert_eq!((hears(&net, DEWI, since), hears(&net, MAYA, since)), ([true; 2], [true; 2]));

        net.engines[0].remove_participant(ROOM, "maya", net.now).expect("removed");
        let removed = net.now;
        assert!(!net.is_there(MAYA));
        net.talk(s(3.0));
        assert_eq!((hears(&net, DEWI, removed), hears(&net, MAYA, removed)), ([false; 2], [false; 2]));
    }
}

#[test]
fn a_second_join_takes_the_place_at_once() {
    for time in [12.0, 19.0] {
        for mut net in nets() {
            net.lose(MAYA);
            net.talk(s(time));
            let again = net.join(ROOM, "maya");
            assert!(!net.is_there(MAYA) && net.is_there(again));
            net.publish(again, Audio);
            net.talk(FAILED_AFTER + GONE_AFTER);
            assert!(net.is_there(again) && net.clients[again].leaves.is_empty());
        }
    }
}

/// Protocol 10 does not know that a connection can be lost, protocol 12 not that it can be resumed
/// after a leave.
#[test]
fn older_clients_are_told_what_they_know() {
    for (protocol, quality) in [(10, pb::ConnectionQuality::Poor), (12, LOST)] {
        let mut net = call(Net::new());
        let old = net.join_as(join_params(ROOM, "raka", protocol));
        net.talk(s(6.0));
        let start = net.now;
        net.lose(MAYA);
        net.talk(s(11.0));
        assert_eq!(told_of_maya(&net, old, start).last().map(|(_, q)| *q), Some(quality), "protocol {protocol}");

        let start = net.now;
        net.cut(old, &[UP, DOWN], true);
        net.talk(FAILED_AFTER + s(0.5));
        assert_about(net.clients[old].closed.expect("closed") - start, FAILED_AFTER);
        assert!(net.clients[old].leaves.is_empty());
    }
}

/// Somebody starts to publish while she is away, and the offer for it does not reach her.
#[test]
fn what_happened_meanwhile_is_there_after_the_resume() {
    for time in [14.0, 19.0] {
        for mut net in nets() {
            net.lose(MAYA);
            net.talk(s(5.0));
            let raka = net.join(ROOM, "raka");
            net.publish(raka, Audio);
            net.talk(s(time - 5.0));
            net.cut(MAYA, &[UP, DOWN], false);
            resume(&mut net);
            net.talk(s(3.0));
            // only Raka speaks
            net.cut(DEWI, &[UP], true);
            net.pass(s(0.5));
            let since = net.now;
            net.talk(s(2.0));
            assert!(hears(&net, MAYA, since)[0], "Raka is not heard after {time} s");
        }
    }
}

/// Without a signal connection to come back on there is nothing to wait for.
#[test]
fn a_session_without_signalling_ends_when_its_connection_failed() {
    let mut net = call(Net::new());
    let pid = net.clients[MAYA].joined.pid;
    net.engines[0].parts.get_mut(&pid).expect("maya").one_shot = true;
    let start = net.now;
    net.lose(MAYA);
    assert_about(until_gone(&mut net, start), FAILED_AFTER);
}

/// A client whose media never arrived has the time to join, as before.
#[test]
fn a_connection_that_never_was_is_not_away() {
    let mut net = Net::new();
    let who = net.join(ROOM, "maya");
    net.cut(who, &[UP, DOWN], true);
    net.publish(who, Audio);
    net.pass(s(58.0));
    assert!(net.is_there(who) && net.clients[who].leaves.is_empty());
    net.pass(s(4.0));
    assert!(!net.is_there(who));
    assert_eq!(net.clients[who].leaves[0].1.reason(), pb::DisconnectReason::JoinFailure);
}
