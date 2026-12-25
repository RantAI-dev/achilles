//! Which announced track a section of the offer publishes, and what the answer tells it.

use super::*;

/// The sound section of [`RED_OFFER`] as `mid`, sending the track `cid`.
fn sound_section(mid: u8, cid: &str) -> String {
    let section = &RED_OFFER[RED_OFFER.find("m=audio").expect("section")..];
    section
        .replace("a=mid:0", &format!("a=mid:{mid}"))
        .replace("stream mic", &format!("stream {cid}"))
        .replace("1111 ", &format!("{}111 ", mid + 1))
}

/// A section that sends a picture in this number of layers.
fn picture_section(mid: u8, cid: &str, layers: usize) -> String {
    let sound = sound_section(mid, cid);
    let transport = &sound[sound.find("c=IN").expect("transport")..sound.find("a=extmap").expect("header extension")];
    let rids = &["q", "h", "f"][..layers];
    let sent: String = rids.iter().map(|r| format!("a=rid:{r} send\r\n")).collect();
    let simulcast = if layers > 1 { format!("{sent}a=simulcast:send {}\r\n", rids.join(";")) } else { String::new() };
    format!(
        "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n{transport}\
         a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n\
         a=extmap:10 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id\r\n\
         a=sendonly\r\na=msid:stream {cid}\r\na=rtcp-mux\r\na=rtpmap:96 VP8/90000\r\na=rtcp-fb:96 nack pli\r\n{simulcast}"
    )
}

/// [`RED_OFFER`] with these sections instead of its own.
fn offer_of(sections: &[String]) -> String {
    let head = &RED_OFFER[..RED_OFFER.find("m=audio").expect("section")];
    let mids: String = (0..sections.len()).map(|mid| format!(" {mid}")).collect();
    head.replace("BUNDLE 0", &format!("BUNDLE{mids}")) + &sections.concat()
}

/// A section the client took its track out of.
fn stopped(section: &str) -> String {
    section.replace("a=sendonly", "a=inactive")
}

fn section_of(answer: &str, mid: u8) -> &str {
    answer.split("\nm=").find(|s| s.contains(&format!("a=mid:{mid}\r\n"))).expect("section")
}

/// The part of an answer for section `mid`, without what belongs to the connection.
fn settings_of(answer: &str, mid: u8) -> Vec<&str> {
    let of_connection = |l: &&str| ["a=ice-", "a=fingerprint", "a=candidate", "a=ssrc"].iter().any(|p| l.starts_with(p));
    section_of(answer, mid).lines().filter(|l| !of_connection(l)).collect()
}

/// What an answer tells the sender of section `mid`: (pause in silence, RED first).
fn told(answer: &str, mid: u8) -> (bool, bool) {
    let section = section_of(answer, mid);
    (section.contains("usedtx=1"), section.split(' ').nth(3) == Some("63"))
}

fn sound_track(cid: &str, dtx: bool, red: bool) -> pb::AddTrackRequest {
    pb::AddTrackRequest { cid: cid.into(), name: cid.into(), disable_dtx: !dtx, disable_red: !red, ..mic() }
}

fn picture_track(cid: &str, layers: usize) -> pb::AddTrackRequest {
    pb::AddTrackRequest {
        cid: cid.into(),
        name: cid.into(),
        r#type: pb::TrackType::Video as i32,
        source: pb::TrackSource::ScreenShare as i32,
        layers: (0..layers).map(|quality| pb::VideoLayer { quality: quality as i32, ..Default::default() }).collect(),
        ..Default::default()
    }
}

fn with_trailer(track: pb::AddTrackRequest) -> pb::AddTrackRequest {
    pb::AddTrackRequest { packet_trailer_features: vec![pb::PacketTrailerFeature::PtfFrameId as i32], ..track }
}

/// str0m reports the sending section `mid`, as it does once the connection is up.
fn report(e: &mut Engine, pid: Pid, mid: u8) {
    let pc = e.parts[&pid].publisher;
    let mid = Mid::from(&*mid.to_string());
    let kind = e.pcs[&pc].rtc.media(mid).expect("section").kind();
    e.on_media_added(pc, mid, kind, str0m::media::Direction::RecvOnly, Instant::now());
}

/// The announced name of the track that section `mid` publishes, and what it asked for.
fn published(e: &Engine, pid: Pid, mid: u8) -> Option<(String, (bool, bool))> {
    let mid = Mid::from(&*mid.to_string());
    let tracks = e.parts[&pid].published.iter().map(|k| &e.tracks[k]);
    let info = tracks.into_iter().find(|t| t.mids.iter().any(|(m, _)| *m == mid)).map(|t| &t.info)?;
    Some((info.name.clone(), (!info.disable_dtx, !info.disable_red)))
}

/// The names of the tracks that the sections `0..n` publish.
fn names(e: &Engine, pid: Pid, n: u8) -> Vec<Option<String>> {
    (0..n).map(|mid| published(e, pid, mid).map(|(name, _)| name)).collect()
}

fn some(names: &[&str]) -> Vec<Option<String>> {
    names.iter().map(|n| Some((*n).to_owned())).collect()
}

/// The announcement of a track that the client may not publish.
fn refused(e: &mut Engine, pid: Pid, track: pb::AddTrackRequest) {
    e.parts.get_mut(&pid).expect("participant").permission.can_publish = false;
    e.add_track(pid, track);
    e.parts.get_mut(&pid).expect("participant").permission.can_publish = true;
}

/// Two sound tracks with opposite settings wait. One section names its track, the client replaced
/// the track of the other since it announced it. Whatever the order, each section is told the
/// settings of the track it then publishes, and the named one publishes its own.
#[test]
fn a_section_is_told_the_settings_of_the_track_it_publishes() {
    for (own, rest) in [((true, false), (false, true)), ((false, true), (true, false))] {
        for named in [0, 1] {
            for named_waits_first in [true, false] {
                let mut e = red_engine();
                let j = join(&mut e, "names", "pub");
                let mut tracks = [sound_track("mic", own.0, own.1), sound_track("music", rest.0, rest.1)];
                if !named_waits_first {
                    tracks.reverse();
                }
                for track in tracks {
                    e.add_track(j.pid, track);
                }
                let sections = [0, 1].map(|mid| sound_section(mid, if mid == named { "mic" } else { "replaced" }));
                let answer = answer_to(&mut e, &j, None, &offer_of(&sections));
                assert_eq!((told(&answer, named), told(&answer, 1 - named)), (own, rest), "{answer}");
                for mid in [0, 1] {
                    report(&mut e, j.pid, mid);
                }
                assert_eq!(published(&e, j.pid, named), Some(("mic".into(), own)));
                assert_eq!(published(&e, j.pid, 1 - named), Some(("music".into(), rest)));
                // and the next answer says the same
                let answer = answer_to(&mut e, &j, None, &offer_of(&sections));
                assert_eq!((told(&answer, named), told(&answer, 1 - named)), (own, rest), "{answer}");
            }
        }
    }
}

/// Two sounds started together, whose sections name no announced track: the first announced one is
/// that of the first section, and each section is told the settings of its own.
#[test]
fn two_sounds_started_together_keep_their_names() {
    let (mic, music) = (sound_track("mic", true, false), sound_track("music", false, true));
    for tracks in [[mic.clone(), music.clone()], [music, mic]] {
        for reported in [[0, 1], [1, 0]] {
            let mut e = red_engine();
            let j = join(&mut e, "sounds", "pub");
            let want = tracks.clone().map(|t| (t.name, (!t.disable_dtx, !t.disable_red)));
            for track in tracks.clone() {
                e.add_track(j.pid, track);
            }
            let sections = [sound_section(0, "x"), sound_section(1, "y")];
            let answer = answer_to(&mut e, &j, None, &offer_of(&sections));
            for mid in reported {
                report(&mut e, j.pid, mid);
            }
            for (mid, want) in [0, 1].into_iter().zip(want) {
                assert_eq!(told(&answer, mid), want.1, "{answer}");
                assert_eq!(published(&e, j.pid, mid), Some(want));
            }
        }
    }
}

/// Two pictures started together: with the same number of layers the order counts, with different
/// ones the layers do, whatever the order.
#[test]
fn two_pictures_started_together_keep_their_names() {
    for (tracks, layers, want) in [
        ([("a", 1), ("b", 1)], [1, 1], ["a", "b"]),
        ([("b", 1), ("a", 1)], [1, 1], ["b", "a"]),
        ([("a", 3), ("b", 3)], [3, 3], ["a", "b"]),
        ([("a", 3), ("b", 1)], [3, 1], ["a", "b"]),
        ([("a", 3), ("b", 1)], [1, 3], ["b", "a"]),
        ([("b", 1), ("a", 3)], [3, 1], ["a", "b"]),
        ([("b", 1), ("a", 3)], [1, 3], ["b", "a"]),
    ] {
        let mut e = red_engine();
        let j = join(&mut e, "pictures", "pub");
        for (cid, layers) in tracks {
            e.add_track(j.pid, picture_track(cid, layers));
        }
        let sections = [picture_section(0, "x", layers[0]), picture_section(1, "y", layers[1])];
        answer_to(&mut e, &j, None, &offer_of(&sections));
        for mid in [1, 0] {
            report(&mut e, j.pid, mid);
        }
        assert_eq!(names(&e, j.pid, 2), some(&want), "{tracks:?} {layers:?}");
    }
}

/// A client adds the section of a track with packet trailer features only after the answer to its
/// announcement, so a plain track announced meanwhile may get the section before it. Then the order
/// says nothing, nothing is published, and the answer stays as it is without a track.
#[test]
fn a_track_whose_section_comes_late_gives_no_order() {
    let sections = [picture_section(0, "x", 1), picture_section(1, "y", 1)];
    let mut e = red_engine();
    let j = join(&mut e, "late", "pub");
    let plain = answer_to(&mut e, &j, None, &offer_of(&sections));
    let j = join(&mut e, "late", "pub2");
    e.add_track(j.pid, with_trailer(picture_track("a", 1)));
    e.add_track(j.pid, picture_track("b", 1));
    let answer = answer_to(&mut e, &j, None, &offer_of(&sections));
    for mid in [0, 1] {
        assert_eq!(settings_of(&answer, mid), settings_of(&plain, mid));
        report(&mut e, j.pid, mid);
    }
    assert_eq!(names(&e, j.pid, 2), [None, None]);
}

/// The names that the sections publish, in order, of a picture "a" announced before a picture "b".
fn in_order(a: pb::AddTrackRequest, b: pb::AddTrackRequest) -> Vec<Option<String>> {
    let mut e = red_engine();
    let j = join(&mut e, "ordered", "pub");
    e.add_track(j.pid, a);
    e.add_track(j.pid, b);
    answer_to(&mut e, &j, None, &offer_of(&[picture_section(0, "x", 1), picture_section(1, "y", 1)]));
    for mid in [1, 0] {
        report(&mut e, j.pid, mid);
    }
    names(&e, j.pid, 2)
}

/// The section of the plain track is there before the other one gets its answer.
#[test]
fn a_late_section_after_a_plain_one_keeps_the_order() {
    let names = in_order(picture_track("a", 1), with_trailer(picture_track("b", 1)));
    assert_eq!(names, some(&["a", "b"]));
}

/// Both wait for their answers, which go out in the order of the announcements.
#[test]
fn two_late_sections_keep_the_order() {
    let names = in_order(with_trailer(picture_track("a", 1)), with_trailer(picture_track("b", 1)));
    assert_eq!(names, some(&["a", "b"]));
}

/// Where the order says nothing, the layers still do.
#[test]
fn the_layers_tell_a_track_whose_section_comes_late() {
    let mut e = red_engine();
    let j = join(&mut e, "layers", "pub");
    e.add_track(j.pid, with_trailer(picture_track("a", 3)));
    e.add_track(j.pid, picture_track("b", 1));
    answer_to(&mut e, &j, None, &offer_of(&[picture_section(0, "x", 1), picture_section(1, "y", 3)]));
    for mid in [0, 1] {
        report(&mut e, j.pid, mid);
    }
    assert_eq!(names(&e, j.pid, 2), some(&["b", "a"]));
}

/// One section, two tracks that could be its own: nothing is published and the answer stays as it is
/// without a track. The next offer has both sections and settles both.
#[test]
fn a_section_that_could_be_two_tracks_waits_for_the_next_offer() {
    let sections = [sound_section(0, "x"), sound_section(1, "y")];
    let mut e = red_engine();
    let j = join(&mut e, "fewer", "pub");
    let plain = answer_to(&mut e, &j, None, &offer_of(&sections[..1]));
    let j = join(&mut e, "fewer", "pub2");
    e.add_track(j.pid, sound_track("mic", true, false));
    e.add_track(j.pid, sound_track("music", false, true));
    let answer = answer_to(&mut e, &j, None, &offer_of(&sections[..1]));
    assert_eq!(told(&answer, 0), told(&plain, 0));
    report(&mut e, j.pid, 0);
    assert_eq!(names(&e, j.pid, 1), [None]);
    let answer = answer_to(&mut e, &j, None, &offer_of(&sections));
    assert_eq!([0, 1].map(|mid| told(&answer, mid)), [(true, false), (false, true)]);
    report(&mut e, j.pid, 1);
    assert_eq!(names(&e, j.pid, 2), some(&["mic", "music"]));
}

/// Two sections, one track: nothing is published and both parts of the answer stay as they are
/// without a track, until one of the sections is gone.
#[test]
fn a_track_that_could_be_two_sections_waits_for_the_next_offer() {
    let sections = [sound_section(0, "x"), sound_section(1, "y")];
    let mut e = red_engine();
    let j = join(&mut e, "more", "pub");
    let plain = answer_to(&mut e, &j, None, &offer_of(&sections));
    let answer = answer_to(&mut e, &j, Some(sound_track("mic", true, false)), &offer_of(&sections));
    for mid in [0, 1] {
        assert_eq!(told(&answer, mid), told(&plain, mid));
        report(&mut e, j.pid, mid);
    }
    assert_eq!(names(&e, j.pid, 2), [None, None]);
    let answer = answer_to(&mut e, &j, None, &offer_of(&[stopped(&sections[0]), sections[1].clone()]));
    assert_eq!(told(&answer, 1), (true, false));
    assert_eq!(names(&e, j.pid, 2), [None, Some("mic".into())]);
}

/// The section of a refused track may come alone or next to the one of a waiting track. Nothing is
/// published until the client has taken it out.
#[test]
fn the_section_of_a_refused_track_gets_no_other_track() {
    for picture in [false, true] {
        let track = |cid: &str| if picture { picture_track(cid, 1) } else { sound_track(cid, true, true) };
        let section = |mid, cid: &str| if picture { picture_section(mid, cid, 1) } else { sound_section(mid, cid) };
        for with_its_own in [false, true] {
            let mut e = red_engine();
            let j = join(&mut e, "refused", "pub");
            refused(&mut e, j.pid, track("no"));
            e.add_track(j.pid, track("yes"));
            let own = with_its_own.then(|| section(1, "y"));
            let sections: Vec<String> = [Some(section(0, "x")), own].into_iter().flatten().collect();
            answer_to(&mut e, &j, None, &offer_of(&sections));
            for mid in 0..sections.len() as u8 {
                report(&mut e, j.pid, mid);
            }
            assert!(e.parts[&j.pid].published.is_empty());
            answer_to(&mut e, &j, None, &offer_of(&[stopped(&sections[0]), section(1, "y")]));
            if !with_its_own {
                report(&mut e, j.pid, 1);
            }
            assert_eq!(names(&e, j.pid, 2), [None, Some("yes".into())]);
        }
    }
}

/// The client keeps the section of a refused track in every offer. A track announced later gets its
/// own section and not that one, unless the kept section names it or carries another id by then.
#[test]
fn a_kept_section_of_a_refused_track_gets_no_later_track() {
    for picture in [false, true] {
        let track = |cid: &str| if picture { picture_track(cid, 1) } else { sound_track(cid, true, true) };
        let section = |mid, cid: &str| if picture { picture_section(mid, cid, 1) } else { sound_section(mid, cid) };
        let start = || {
            let mut e = red_engine();
            let j = join(&mut e, "kept", "pub");
            refused(&mut e, j.pid, track("no"));
            for _ in 0..3 {
                answer_to(&mut e, &j, None, &offer_of(&[section(0, "x")]));
            }
            report(&mut e, j.pid, 0);
            (e, j)
        };
        let (mut e, j) = start();
        e.add_track(j.pid, track("yes"));
        assert_eq!(names(&e, j.pid, 1), [None]);
        for _ in 0..2 {
            answer_to(&mut e, &j, None, &offer_of(&[section(0, "x"), section(1, "y")]));
        }
        report(&mut e, j.pid, 1);
        assert_eq!(names(&e, j.pid, 2), [None, Some("yes".into())]);
        // an announced id still counts
        e.add_track(j.pid, track("x"));
        assert_eq!(names(&e, j.pid, 2), some(&["x", "yes"]));
        // and so does the section once it sends something else
        let (mut e, j) = start();
        e.add_track(j.pid, track("yes"));
        answer_to(&mut e, &j, None, &offer_of(&[section(0, "z")]));
        assert_eq!(names(&e, j.pid, 1), some(&["yes"]));
    }
}

/// After a resume the offer may come before the announcement, so a new section is not taken for the
/// one of a track that was refused before: its own track is published after one more offer.
#[test]
fn a_section_offered_after_a_resume_is_not_the_refused_one() {
    let mut e = red_engine();
    let j = join(&mut e, "resumed", "pub");
    refused(&mut e, j.pid, sound_track("no", true, true));
    let again = resume(&mut e, "resumed", "pub");
    assert_eq!(again.pid, j.pid);
    let offer = offer_of(&[sound_section(0, "x")]);
    answer_to(&mut e, &again, None, &offer);
    report(&mut e, j.pid, 0);
    e.add_track(j.pid, sound_track("yes", true, true));
    assert_eq!(names(&e, j.pid, 1), [None]);
    answer_to(&mut e, &again, None, &offer);
    assert_eq!(names(&e, j.pid, 1), some(&["yes"]));
}

/// A refusal holds nothing up for a section that names its track, nor for the other kind.
#[test]
fn a_refused_track_leaves_the_clear_ones_alone() {
    let mut e = red_engine();
    let j = join(&mut e, "refused", "pub");
    refused(&mut e, j.pid, sound_track("no", true, true));
    e.add_track(j.pid, sound_track("mic", true, true));
    e.add_track(j.pid, picture_track("a", 1));
    let sections = [sound_section(0, "x"), sound_section(1, "mic"), picture_section(2, "y", 1)];
    answer_to(&mut e, &j, None, &offer_of(&sections));
    for mid in [0, 1, 2] {
        report(&mut e, j.pid, mid);
    }
    assert_eq!(names(&e, j.pid, 3), [None, Some("mic".into()), Some("a".into())]);
}

/// A track announced between an offer and the connection changes nothing for the sections of that
/// offer, and is the one of the section in the next.
#[test]
fn a_later_track_changes_no_earlier_section() {
    let sections = [sound_section(0, "x"), sound_section(1, "y")];
    let mut e = red_engine();
    let j = join(&mut e, "later", "pub");
    let first = sound_track("mic", true, false);
    let answer = answer_to(&mut e, &j, Some(first), &offer_of(&sections[..1]));
    assert_eq!(told(&answer, 0), (true, false));
    let answer = answer_to(&mut e, &j, Some(sound_track("music", false, true)), &offer_of(&sections));
    assert_eq!([0, 1].map(|mid| told(&answer, mid)), [(true, false), (false, true)]);
    e.add_track(j.pid, sound_track("more", true, true));
    for mid in [1, 0] {
        report(&mut e, j.pid, mid);
    }
    assert_eq!(names(&e, j.pid, 2), some(&["mic", "music"]));
}

/// While a client reconnects, its offer may come before the announcement: that settles the section
/// then. Two sections wait until both tracks are announced.
#[test]
fn an_announcement_after_the_offer_settles_its_section() {
    for n in [1, 2] {
        let sections = [sound_section(0, "x"), sound_section(1, "y")];
        let mut e = red_engine();
        let j = join(&mut e, "overtaken", "pub");
        answer_to(&mut e, &j, None, &offer_of(&sections[..n]));
        for mid in 0..n as u8 {
            report(&mut e, j.pid, mid);
        }
        let want = ["mic", "music"];
        for (i, name) in want[..n].iter().enumerate() {
            assert_eq!(e.parts[&j.pid].published.len(), 0, "{i} of {n} announced");
            e.add_track(j.pid, sound_track(name, true, true));
        }
        assert_eq!(names(&e, j.pid, n as u8), some(&want[..n]));
    }
}

/// A section that seemed to be the one of the only waiting track names another, announced later.
#[test]
fn an_id_overrules_an_assignment_without_one() {
    let sections = [sound_section(0, "mic"), sound_section(1, "y")];
    let mut e = red_engine();
    let j = join(&mut e, "overrule", "pub");
    answer_to(&mut e, &j, Some(sound_track("music", false, true)), &offer_of(&sections[..1]));
    let answer = answer_to(&mut e, &j, Some(sound_track("mic", true, false)), &offer_of(&sections));
    assert_eq!([0, 1].map(|mid| told(&answer, mid)), [(true, false), (false, true)]);
    for mid in [1, 0] {
        report(&mut e, j.pid, mid);
    }
    assert_eq!(names(&e, j.pid, 2), some(&["mic", "music"]));
}

/// A section without a known id may be that of a waiting backup codec: next to a waiting track it is
/// not clear, unless the layers tell.
#[test]
fn a_backup_codec_waits_like_a_track() {
    for (layers, want) in [(1, [None, None]), (3, [Some("a"), Some("b")])] {
        let mut e = red_engine();
        let j = join(&mut e, "backup", "pub");
        let first = picture_section(0, "a", 1);
        answer_to(&mut e, &j, Some(picture_track("a", 1)), &offer_of(std::slice::from_ref(&first)));
        report(&mut e, j.pid, 0);
        let sid = e.tracks[&e.parts[&j.pid].published[0]].info.sid.clone();
        e.add_track(j.pid, pb::AddTrackRequest { sid, ..picture_track("a2", 1) });
        e.add_track(j.pid, picture_track("b", layers));
        let sections = [first, picture_section(1, "x", 1), picture_section(2, "y", layers)];
        answer_to(&mut e, &j, None, &offer_of(&sections));
        for mid in [1, 2] {
            report(&mut e, j.pid, mid);
        }
        assert_eq!(names(&e, j.pid, 3)[1..], want.map(|n| n.map(str::to_owned)));
    }
}

/// A section that only received sends now: its track id is the one of the offer that says so.
#[test]
fn a_section_that_starts_to_send_publishes_the_track_it_names_now() {
    let receiving = sound_section(0, "x").replace("a=sendonly", "a=recvonly").replace("a=msid:stream x\r\n", "");
    let mut e = red_engine();
    let j = join(&mut e, "reuse", "pub");
    answer_to(&mut e, &j, None, &offer_of(&[receiving]));
    e.add_track(j.pid, sound_track("music", false, true));
    let answer = answer_to(&mut e, &j, Some(sound_track("mic", true, false)), &offer_of(&[sound_section(0, "mic")]));
    assert_eq!(told(&answer, 0), (true, false));
    let pc = e.parts[&j.pid].publisher;
    e.on_media_changed(pc, Mid::from("0"), str0m::media::Direction::RecvOnly, Instant::now());
    assert_eq!(published(&e, j.pid, 0), Some(("mic".into(), (true, false))));
}

/// The track of a section was taken down while the client goes on sending. str0m does not report
/// that section again, so it takes no track from the next one.
#[test]
fn a_section_whose_track_was_taken_down_holds_no_other_track() {
    let mut e = red_engine();
    let j = join(&mut e, "gone", "pub");
    let first = sound_section(0, "mic");
    answer_to(&mut e, &j, Some(sound_track("mic", true, true)), &offer_of(std::slice::from_ref(&first)));
    report(&mut e, j.pid, 0);
    let key = e.parts[&j.pid].published[0];
    e.unpublish_track(key, true);
    let answer = answer_to(&mut e, &j, Some(sound_track("music", true, false)), &offer_of(&[first, sound_section(1, "replaced")]));
    assert_eq!((told(&answer, 0).0, told(&answer, 1)), (false, (true, false)));
    report(&mut e, j.pid, 1);
    assert_eq!(published(&e, j.pid, 1), Some(("music".into(), (true, false))));
}

/// A section is free again once its track is gone, whoever ended it: the client uses it for a new
/// track under an id that nobody announced, and the section gets that track and its settings.
#[test]
fn a_section_that_is_used_again_gets_the_new_track() {
    for taken_down in [false, true] {
        let mut e = red_engine();
        let j = join(&mut e, "again", "pub");
        let pc = e.parts[&j.pid].publisher;
        let mid = Mid::from("0");
        let first = sound_section(0, "x");
        answer_to(&mut e, &j, Some(sound_track("mic", true, false)), &offer_of(std::slice::from_ref(&first)));
        report(&mut e, j.pid, 0);
        assert_eq!(published(&e, j.pid, 0), Some(("mic".into(), (true, false))));
        if taken_down {
            let key = e.parts[&j.pid].published[0];
            e.unpublish_track(key, true);
        }
        answer_to(&mut e, &j, None, &offer_of(&[stopped(&first)]));
        e.on_media_changed(pc, mid, str0m::media::Direction::Inactive, Instant::now());
        assert!(e.parts[&j.pid].published.is_empty());
        let answer = answer_to(&mut e, &j, Some(sound_track("music", false, true)), &offer_of(&[sound_section(0, "y")]));
        assert_eq!(told(&answer, 0), (false, true), "{answer}");
        e.on_media_changed(pc, mid, str0m::media::Direction::RecvOnly, Instant::now());
        assert_eq!(published(&e, j.pid, 0), Some(("music".into(), (false, true))));
    }
}

/// The same for a section that waited for a backup codec whose track went before it was bound.
#[test]
fn a_section_of_a_withdrawn_backup_codec_gets_the_new_track() {
    let mut e = red_engine();
    let j = join(&mut e, "withdrawn", "pub");
    let first = picture_section(0, "a", 1);
    answer_to(&mut e, &j, Some(picture_track("a", 1)), &offer_of(std::slice::from_ref(&first)));
    report(&mut e, j.pid, 0);
    let key = e.parts[&j.pid].published[0];
    let sid = e.tracks[&key].info.sid.clone();
    let backup = pb::AddTrackRequest { sid, ..picture_track("a2", 1) };
    let second = picture_section(1, "x", 1);
    answer_to(&mut e, &j, Some(backup), &offer_of(&[first.clone(), second.clone()]));
    assert!(e.parts[&j.pid].unbound[0].takes.is_some());
    e.unpublish_track(key, true);
    answer_to(&mut e, &j, None, &offer_of(&[stopped(&first), stopped(&second)]));
    e.add_track(j.pid, picture_track("b", 1));
    answer_to(&mut e, &j, None, &offer_of(&[stopped(&first), picture_section(1, "y", 1)]));
    report(&mut e, j.pid, 1);
    assert_eq!(names(&e, j.pid, 2), [None, Some("b".into())]);
}

/// A section with another codec of a published track is told the settings of that track, and leaves
/// the waiting one to the section after it.
#[test]
fn a_section_of_a_backup_codec_is_told_the_settings_of_its_track() {
    let mut e = red_engine();
    let j = join(&mut e, "backup", "pub");
    let first = sound_section(0, "mic");
    answer_to(&mut e, &j, Some(sound_track("mic", true, false)), &offer_of(std::slice::from_ref(&first)));
    report(&mut e, j.pid, 0);
    let sid = e.tracks[&e.parts[&j.pid].published[0]].info.sid.clone();
    e.add_track(j.pid, pb::AddTrackRequest { sid, ..sound_track("mic-backup", true, false) });
    e.add_track(j.pid, sound_track("music", false, true));
    let sections = [first, sound_section(1, "mic-backup"), sound_section(2, "replaced")];
    let answer = answer_to(&mut e, &j, None, &offer_of(&sections));
    assert_eq!([1, 2].map(|mid| told(&answer, mid)), [(true, false), (false, true)]);
    for mid in [1, 2] {
        report(&mut e, j.pid, mid);
    }
    assert_eq!(published(&e, j.pid, 1), Some(("mic".into(), (true, false))));
    assert_eq!(published(&e, j.pid, 2), Some(("music".into(), (false, true))));
}
