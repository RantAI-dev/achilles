//! How long a person who was away for a while waits for the cameras of the others.
//!
//! A browser shows nothing until it has a whole key frame. Left alone, it asks for one 3 s after
//! its last picture. The clients of this net ask only where a test says so: what is measured is
//! what the server does by itself.

use super::wire::{DOWN, Got, MAYA, Net, ROOM, UP, s};
use super::*;

const PEOPLE: [&str; 4] = ["maya", "dewi", "bima", "sari"];
/// From the first packet of a camera to its picture. LiveKit takes less than a second in all.
const WAIT: f32 = 0.6;

fn nets(nacks: bool) -> impl Iterator<Item = (&'static str, Net)> {
    [("two connections", Net::new()), ("two shards", Net::two_shards()), ("one connection", Net::single_pc())]
        .into_iter()
        .map(move |(name, mut net)| {
            net.nacks = nacks;
            (name, meeting(net))
        })
}

/// The connection Maya receives on.
fn way(net: &Net) -> usize {
    if net.single_pc { UP } else { DOWN }
}

/// Maya and three people with cameras, which everybody shows in the middle size.
fn meeting(mut net: Net) -> Net {
    for (who, name) in PEOPLE.iter().enumerate() {
        assert_eq!(net.join(ROOM, name), who);
        net.publish(who, MediaKind::Audio);
        net.pass(s(0.5));
        if who != MAYA {
            net.show(who, "cam", &["q", "h", "f"]);
            net.pass(s(0.5));
        }
    }
    net.talk(s(2.0));
    for viewer in 0..PEOPLE.len() {
        let track_sids = net.clients.iter().flat_map(|c| &c.cams).map(|cam| cam.sid.clone()).collect();
        let quality = pb::VideoQuality::Medium as i32;
        net.signal(viewer, Req::TrackSetting(pb::UpdateTrackSettings { track_sids, quality, ..Default::default() }));
    }
    net.talk(s(8.0));
    assert_eq!(pictures(&net, net.now - s(0.5)).len(), 3, "she sees three cameras");
    for who in 1..PEOPLE.len() {
        let off: Vec<bool> = net.clients[who].cams[0].sizes.iter().map(|size| size.is_off).collect();
        assert_eq!(off[1..], [false, true], "the middle size is sent, the large one is not");
    }
    net
}

/// What Maya gets of pictures since, and when the first packet of each came.
fn pictures(net: &Net, since: Instant) -> Vec<(Mid, Instant)> {
    let mut found: Vec<(Mid, Instant)> = Vec::new();
    for g in net.clients[MAYA].got.iter().filter(|g| g.at >= since && g.kind == MediaKind::Video && !g.is_blank()) {
        if !found.iter().any(|(mid, _)| *mid == g.mid) {
            found.push((g.mid, g.at));
        }
    }
    found
}

/// When a decoder has a picture again: a key frame is whole and nothing is missing after it.
fn shown(net: &Net, mid: Mid, since: Instant) -> Option<Instant> {
    let mut have = std::collections::BTreeMap::<u64, &Got>::new();
    for g in net.clients[MAYA].got.iter().filter(|g| g.at >= since && g.mid == mid && !g.is_blank()) {
        have.insert(g.seq, g);
        let Some(key) = have.iter().rev().find(|(_, g)| g.is_key()).map(|(seq, _)| *seq) else { continue };
        let is_whole = have.range(key..).zip(key..).all(|((seq, _), n)| *seq == n);
        if is_whole && have.range(key..).any(|(_, g)| g.marker) {
            return Some(g.at);
        }
    }
    None
}

/// Maya is away for 17 s, and one of the others starts to share the screen meanwhile.
fn away(net: &mut Net) {
    net.lose(MAYA);
    net.talk(s(9.0));
    net.show(1, "screen", &[]);
    net.talk(s(8.0));
}

/// The way of a browser: a new signal connection, new credentials and a new port.
/// A packet from the server takes `late`, or does not come at all.
fn come_back(net: &mut Net, late: Option<f32>) -> Instant {
    net.restore(MAYA);
    let way = way(net);
    net.clients[MAYA].peers[way].late = s(late.unwrap_or_default());
    net.clients[MAYA].peers[way].cut_in = late.is_none();
    net.resume(MAYA, ROOM, "maya").expect("the person is still there");
    net.restart_ice_elsewhere(MAYA);
    net.now
}

/// Every camera has a picture [`WAIT`] after its first packet. `problems` gets those that do not.
fn check(net: &Net, title: &str, back: Instant, problems: &mut Vec<String>) {
    let ms = |at: Instant| (at - back).as_millis();
    let seen = pictures(net, back);
    if seen.len() != 4 {
        problems.push(format!("{title}: {} pictures of 4", seen.len()));
    }
    for (mid, first) in seen {
        let shown = shown(net, mid, back);
        if shown.is_none_or(|at| at > first + s(WAIT)) {
            let old = net.clients[MAYA].peers[way(net)].to_old.len();
            let shown = shown.map(ms);
            problems.push(format!("{title}: first packet after {} ms, picture after {shown:?}, {old} packets to the old port", ms(first)));
        }
    }
}

fn none(problems: Vec<String>) {
    assert!(problems.is_empty(), "without a picture in time:\n{}", problems.join("\n"));
}

/// The first signed check comes before the client can hear the server on its new port: until it
/// has chosen that pair, everything goes to the old one.
#[test]
fn a_key_frame_follows_the_client_to_its_new_port() {
    let mut problems = Vec::new();
    for (name, mut net) in nets(false) {
        away(&mut net);
        let back = come_back(&mut net, Some(0.06));
        net.talk(s(3.0));
        check(&net, name, back, &mut problems);
    }
    none(problems);
}

/// The server hears the client a while before the client hears the server.
#[test]
fn a_key_frame_comes_when_the_way_to_the_client_opens_later() {
    let mut problems = Vec::new();
    for (name, mut net) in nets(false) {
        away(&mut net);
        let way = way(&net);
        let back = come_back(&mut net, None);
        net.talk(s(0.7));
        net.clients[MAYA].peers[way].cut_in = false;
        net.talk(s(3.0));
        check(&net, name, back, &mut problems);
    }
    none(problems);
}

/// Every second packet is lost in the first moments. The client asks for each that it misses,
/// those of the 17 s before too.
#[test]
fn a_key_frame_with_holes_is_made_whole() {
    let mut problems = Vec::new();
    for (name, mut net) in nets(true) {
        away(&mut net);
        let way = way(&net);
        net.clients[MAYA].peers[way].thin = 2;
        let back = come_back(&mut net, Some(0.0));
        net.talk(s(0.2));
        net.clients[MAYA].peers[way].thin = 0;
        net.talk(s(3.0));
        check(&net, name, back, &mut problems);
    }
    none(problems);
}

/// The estimate fell meanwhile, so another size is wanted than the one that was sent.
#[test]
fn a_fallen_estimate_does_not_hold_the_cameras_up() {
    let mut problems = Vec::new();
    for (name, mut net) in nets(false).take(2) {
        away(&mut net);
        let mut fell = 0;
        for e in &mut net.engines {
            for pc in e.sub_by_pc.keys().copied().collect::<Vec<_>>() {
                e.on_sub_bwe(pc, 100_000);
            }
            let tracks = e.subs.values().flat_map(|s| s.downtracks.values());
            fell += tracks.filter(|dt| dt.selector.current() == Some(1) && dt.selector.target() == Some(0)).count();
        }
        assert!(fell >= 3, "the estimate changed nothing");
        let back = come_back(&mut net, Some(0.0));
        net.talk(s(3.0));
        check(&net, name, back, &mut problems);
    }
    none(problems);
}

/// The senders are asked until the client says that it receives something: at once when it asks
/// for what it missed, later when it only reports, and for 10 s when it never says anything.
#[test]
fn asking_for_key_frames_ends() {
    for (says, nacks, end, kinds) in [("asks", true, 1.1, 3), ("reports", false, 1.6, 1), ("nothing", true, 10.6, 1)] {
        for (name, mut net) in nets(nacks).take(kinds) {
            away(&mut net);
            let back = come_back(&mut net, (says != "nothing").then_some(0.0));
            net.talk(s(if says == "nothing" { 12.0 } else { 3.0 }));
            for c in &net.clients[1..] {
                let keys = c.cams[0].sizes[1].keys.iter().filter(|at| **at >= back);
                let keys: Vec<f32> = keys.map(|at| (*at - back).as_secs_f32()).collect();
                let title = format!("{name}, the client {says}: {keys:?}");
                assert!(!keys.is_empty() && keys.iter().all(|at| *at < end), "{title}");
                assert!(says != "nothing" || keys[keys.len() - 1] > 9.0, "{title}");
            }
        }
    }
}

/// Nobody makes key frames of a picture that she does not look at.
#[test]
fn a_hidden_camera_makes_no_key_frame() {
    for (name, mut net) in nets(true).take(1) {
        let track_sids = vec![net.clients[1].cams[0].sid.clone()];
        net.signal(MAYA, Req::TrackSetting(pb::UpdateTrackSettings { track_sids, disabled: true, ..Default::default() }));
        net.talk(s(1.0));
        away(&mut net);
        let back = come_back(&mut net, Some(0.0));
        net.talk(s(3.0));
        let sizes = |who: usize| net.clients[who].cams[0].sizes.iter();
        let keys = |who: usize| sizes(who).flat_map(|size| &size.keys).filter(|at| **at >= back).count();
        assert_eq!((keys(1), keys(2) > 0), (0, true), "{name}");
    }
}

/// A call that never stopped, over a network that loses 2 % and then 5 % of the media.
#[test]
fn what_a_poor_network_loses_is_sent_again() {
    for (name, mut net) in nets(true) {
        // primes, or the loss falls into step with the pictures
        for every in [53, 19] {
            let way = way(&net);
            net.clients[MAYA].peers[way].thin = every;
            let start = net.now;
            net.talk(s(5.0));
            net.clients[MAYA].peers[way].thin = 0;
            net.talk(s(1.0));
            let mut again = 0;
            for (mid, _) in pictures(&net, start) {
                let got = || net.clients[MAYA].got.iter().filter(|g| g.mid == mid);
                let before = got().filter(|g| g.at <= start).map(|g| g.seq).max();
                let mut seqs: Vec<u64> = got().map(|g| g.seq).filter(|seq| Some(*seq) > before).collect();
                again += seqs.windows(2).filter(|w| w[1] < w[0]).count();
                seqs.sort_unstable();
                seqs.dedup();
                let all = seqs[seqs.len() - 1] - seqs[0] + 1;
                assert_eq!(seqs.len() as u64, all, "{name}, one of {every} lost: some never came");
            }
            assert!(again > 5, "{name}, one of {every} lost: {again} came later");
        }
    }
}

/// The browser is told for each picture on which stream lost packets come again.
#[test]
fn each_picture_has_a_stream_for_what_is_sent_again() {
    let told = |net: &Net| {
        let sdp = &net.clients[MAYA].sdp;
        let sections = sdp.split("\r\nm=").filter(|m| m.starts_with("video") && !m.contains("a=inactive") && !m.contains("a=recvonly"));
        let sections: Vec<&str> = sections.collect();
        for section in &sections {
            assert!(section.contains("a=rtpmap:96 VP8/90000"), "{section}");
            assert!(section.contains("a=rtpmap:97 rtx/90000") && section.contains("a=fmtp:97 apt=96"), "{section}");
            assert!(section.contains("a=rtcp-fb:96 nack\r\n"), "{section}");
            let pair = section.split_once("a=ssrc-group:FID ").expect("a pair of streams").1.lines().next().expect("a line");
            let pair: Vec<&str> = pair.split(' ').collect();
            assert_eq!(pair.len(), 2);
            assert!(pair.iter().all(|ssrc| section.contains(&format!("a=ssrc:{ssrc} "))), "{section}");
        }
        sections.len()
    };
    for (name, mut net) in nets(true) {
        assert_eq!(told(&net), 3, "{name}");
        away(&mut net);
        come_back(&mut net, Some(0.0));
        net.talk(s(2.0));
        assert_eq!(told(&net), 4, "{name}, after the restart");
    }
}
