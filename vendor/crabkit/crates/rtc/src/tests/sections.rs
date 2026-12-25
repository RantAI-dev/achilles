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
