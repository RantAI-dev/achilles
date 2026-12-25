//! How often a sender is asked for a key frame.

use str0m::media::KeyframeRequestKind;

use super::wire::{DEWI, DOWN, MAYA, Net, ROOM, UP, s};
use super::*;

/// Maya sees the middle size of Dewi's camera, and nobody asked for a key frame for a while.
fn nets() -> [(&'static str, Net); 2] {
    [("one shard", Net::new()), ("two shards", Net::two_shards())].map(|(name, mut net)| {
        for (who, person) in ["maya", "dewi"].iter().enumerate() {
            assert_eq!(net.join(ROOM, person), who);
            net.publish(who, MediaKind::Audio);
            net.pass(s(0.5));
        }
        net.show(DEWI, "cam", &["q", "h", "f"]);
        net.talk(s(1.0));
        let track_sids = vec![net.clients[DEWI].cams[0].sid.clone()];
        let quality = pb::VideoQuality::Medium as i32;
        net.signal(MAYA, Req::TrackSetting(pb::UpdateTrackSettings { track_sids, quality, ..Default::default() }));
        net.talk(s(3.0));
        (name, net)
    })
}

/// Maya's browser asks for a key frame.
fn ask(net: &mut Net) {
    let mid = net.clients[MAYA].got.iter().rev().find(|g| g.kind == MediaKind::Video).expect("a picture").mid;
    let mut api = net.clients[MAYA].peers[DOWN].rtc.direct_api();
    api.stream_rx_by_mid(mid, None).expect("a stream").request_keyframe(KeyframeRequestKind::Pli);
}

/// When Dewi sent key frames of the middle size, in ms since.
fn keys(net: &Net, since: Instant) -> Vec<u128> {
    let keys = net.clients[DEWI].cams[0].sizes[1].keys.iter();
    keys.filter(|at| **at >= since).map(|at| (*at - since).as_millis()).collect()
}

/// The key frame for the first request may be lost on its way to the client that asks again.
#[test]
fn an_early_request_is_kept_until_the_sender_may_be_asked_again() {
    for (name, mut net) in nets() {
        let start = net.now;
        for _ in 0..3 {
            ask(&mut net);
            net.talk(s(0.15));
        }
        net.talk(s(2.0));
        let keys = keys(&net, start);
        assert_eq!(keys.len(), 2, "{name}: one at once and one for both that came early, {keys:?}");
        assert!(keys[0] < 100 && (500..700).contains(&keys[1]), "{name}: {keys:?}");
    }
}

#[test]
fn a_kept_request_is_dropped_when_a_key_frame_came_since() {
    for (name, mut net) in nets() {
        // the first request takes a while to the sender
        net.clients[DEWI].peers[UP].late = s(0.3);
        let start = net.now;
        ask(&mut net);
        net.talk(s(0.2));
        ask(&mut net);
        net.talk(s(2.0));
        let keys = keys(&net, start);
        assert_eq!(keys.len(), 1, "{name}: {keys:?}");
    }
}

#[test]
fn a_sender_is_asked_at_most_twice_a_second() {
    for (name, mut net) in nets() {
        let start = net.now;
        for _ in 0..25 {
            ask(&mut net);
            net.talk(s(0.12));
        }
        let keys = keys(&net, start);
        assert!((5..=6).contains(&keys.len()), "{name}: {keys:?}");
        // the picture after the request is the key frame, up to 40 ms later
        assert!(keys.windows(2).all(|w| w[1] - w[0] >= 460), "{name}: {keys:?}");
    }
}
