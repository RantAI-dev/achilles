//! Which section of a client with one connection carries which track, from one offer to the next.

use super::*;

/// The sections the engine asked for since the last call: (sound, pictures) for each time.
fn asked(q: &crate::SignalQueue) -> Vec<(u32, u32)> {
    let messages = q.take_all().into_iter().map(|m| m.into_message().message);
    messages
        .filter_map(|m| match m {
            Some(Resp::MediaSectionsRequirement(r)) => Some((r.num_audios, r.num_videos)),
            _ => None,
        })
        .collect()
}

/// A client that comes back always offers, whether or not it has seen what the engine asked for.
#[test]
fn a_track_whose_requirement_was_lost_gets_a_section_after_the_next_offer() {
    let mut e = engine();
    let a = join_with(&mut e, "r", "a", true);
    let b = join(&mut e, "r", "b");
    let now = Instant::now();
    let sub = e.sub_id(a.pid);
    add_down(&mut e, sub, &b, 1, now);
    assert_eq!(asked(&a.signal), [(1, 0)], "this one is lost with its connection");
    let back = connect(&mut e, "r", "a", true, true);
    assert_eq!(back.pid, a.pid);
    assert!(offer_sections(&mut e, sub, &[], now).is_empty());
    e.process(now);
    assert_eq!(asked(&back.signal), [(1, 0)]);
    assert_eq!(offer_sections(&mut e, sub, &[(Mid::from("5"), true)], now), [("5".to_owned(), "TR_1".to_owned())]);
}

/// An offer of a browser that sends nothing, with these sections: (mid, kind, direction).
fn listening(sections: &[(u8, MediaKind, &str)]) -> String {
    let transport = &RED_OFFER[RED_OFFER.find("c=IN").expect("transport")..RED_OFFER.find("a=mid").expect("mid")];
    let mids: String = sections.iter().map(|(mid, ..)| format!(" {mid}")).collect();
    let mut sdp = RED_OFFER[..RED_OFFER.find("m=audio").expect("section")].replace("BUNDLE 0", &format!("BUNDLE{mids}"));
    for (mid, kind, way) in sections {
        let (media, codec) = match kind {
            MediaKind::Audio => ("audio 9 UDP/TLS/RTP/SAVPF 111", "a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\n"),
            MediaKind::Video => (
                "video 9 UDP/TLS/RTP/SAVPF 96 97",
                "a=rtpmap:96 VP8/90000\r\na=rtcp-fb:96 nack\r\na=rtcp-fb:96 nack pli\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\n",
            ),
        };
        sdp += &format!("m={media}\r\n{transport}a=mid:{mid}\r\na={way}\r\na=rtcp-mux\r\n{codec}");
    }
    sdp
}

/// What the answer says of section `mid`: the direction, the track in its msid and its SSRCs.
fn said(answer: &str, mid: u8) -> (String, Option<String>, Vec<String>) {
    let section = answer.split("\nm=").find(|s| s.contains(&format!("a=mid:{mid}\r\n"))).expect("section");
    let ways = ["sendonly", "sendrecv", "recvonly", "inactive"];
    let way = section.lines().filter_map(|l| ways.iter().find(|w| l.strip_prefix("a=") == Some(w))).next();
    let msid = section.lines().find_map(|l| l.strip_prefix("a=msid:")).and_then(|m| m.split(' ').nth(1));
    let mut ssrcs: Vec<String> =
        section.lines().filter_map(|l| l.strip_prefix("a=ssrc:")?.split(' ').next()).map(str::to_owned).collect();
    ssrcs.dedup();
    ((*way.expect("direction")).to_owned(), msid.map(str::to_owned), ssrcs)
}

#[test]
fn a_section_whose_track_ended_is_answered_as_one_that_sends_nothing() {
    let mut e = engine();
    let a = join_with(&mut e, "r", "a", true);
    let b = join(&mut e, "r", "b");
    let now = Instant::now();
    let sub = e.sub_id(a.pid);
    let offer = listening(&[(0, MediaKind::Audio, "recvonly"), (1, MediaKind::Audio, "recvonly")]);
    let (first, _) = (add_down(&mut e, sub, &b, 1, now), add_down(&mut e, sub, &b, 2, now));
    let answer = answer_to(&mut e, &a, None, &offer);
    assert_eq!([0, 1].map(|mid| said(&answer, mid).1), [Some("TR_1".into()), Some("TR_2".into())]);
    e.on_relay(Relay::RemoveDown { sub, track: first }, now);
    // the browser goes on offering to receive there
    for _ in 0..2 {
        let answer = answer_to(&mut e, &a, None, &offer);
        assert_eq!(said(&answer, 0), ("inactive".to_owned(), None, Vec::new()), "{answer}");
        let (way, track, ssrcs) = said(&answer, 1);
        assert_eq!((&*way, track.as_deref(), ssrcs.len()), ("sendonly", Some("TR_2"), 1), "the other one goes on");
    }
}

/// The client offered to send there, announced no track and turned the section round.
#[test]
fn a_section_that_no_longer_sends_waits_for_no_track() {
    let mut e = engine();
    let a = join_with(&mut e, "r", "a", true);
    let b = join(&mut e, "r", "b");
    let now = Instant::now();
    answer_to(&mut e, &a, None, &listening(&[(0, MediaKind::Audio, "sendonly")]));
    assert_eq!(e.parts[&a.pid].unbound.len(), 1);
    let sub = e.sub_id(a.pid);
    add_down(&mut e, sub, &b, 1, now);
    let answer = answer_to(&mut e, &a, None, &listening(&[(0, MediaKind::Audio, "recvonly")]));
    assert!(e.parts[&a.pid].unbound.is_empty());
    assert_eq!(said(&answer, 0).1.as_deref(), Some("TR_1"));
}
