#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The first content of a deck (docs/slides.md): an empty document takes the seed and nothing
//! else, and no later update writes new blocks as the seed's client.

mod support;

use achilles_crdt::HandlerViolation;
use achilles_slide_codec::deck::{Content, Source, Sourced};
use achilles_slides::{SEED, stored_deck};
use support::*;
use yrs::{Map, Transact};

/// An update that writes one setting.
fn resized(client: &Client) -> Vec<u8> {
    client.edit(|txn, roots| {
        roots
            .settings
            .insert(txn, "size", any(&serde_json::json!([9_144_000, 6_858_000])));
    })
}

#[test]
fn an_empty_document_takes_the_seed_and_nothing_else() {
    let mut changed = SEED.to_vec();
    let at = SEED.windows(5).position(|name| name == b"Arial").unwrap();
    changed[at] = b'B';
    let other = [
        ("one byte changed", changed),
        ("a shortened copy", SEED[..SEED.len() - 1].to_vec()),
        ("another deck", deck()),
        ("one setting", resized(&Client::new(CLIENT, &[]))),
        ("the seed and one more key", {
            let client = Client::new(CLIENT, SEED);
            let more = client.edit(|txn, roots| {
                roots
                    .settings
                    .insert(txn, "more", any(&serde_json::json!(1)));
            });
            yrs::merge_updates_v1([SEED, more.as_slice()]).unwrap()
        }),
    ];
    for (case, update) in other {
        let mut room = Room::empty();
        assert_eq!(room.check(&update), Err(S), "{case}");
        assert_eq!(room.run(SEED).err(), None, "{case}: the seed after");
    }
}

#[test]
fn the_seed_loads_and_two_people_may_send_it() {
    let mut room = Room::empty();
    assert_eq!(room.run(&[0, 0]).err(), None, "nothing is no first content");
    assert_eq!(room.run(SEED).err(), None);
    let stored = room.snapshot();
    assert_eq!(room.run(SEED).err(), None, "sent again");
    assert_eq!(room.snapshot(), stored, "sent again changes nothing");
    let again = Room::load(&room.snapshot());
    assert!(!again.poisoned());
    assert_eq!(again.structure(), room.structure());
    let client = Client::new(CLIENT, SEED);
    assert!(client.roots.pages.len(&client.doc.transact()) > 0);
    assert_eq!(room.run(&resized(&client)).err(), None, "an edit after");
}

#[test]
fn the_seeds_client_writes_no_new_blocks() {
    let mut room = Room::empty();
    room.run(SEED).unwrap();
    let late = resized(&Client::new(1, SEED));
    assert_eq!(room.run(&late), Err(HandlerViolation::Structural));
}

#[test]
fn the_seed_reads_as_one_master_six_layouts_and_a_title_slide() {
    let deck = stored_deck(&Client::new(CLIENT, SEED).doc);
    assert_eq!(deck.skipped, 0);
    let masters: Vec<&str> = deck.masters.iter().map(|m| m.page.id.as_str()).collect();
    assert_eq!(masters, ["m"]);
    let layouts: Vec<&str> = deck.layouts.iter().map(|l| l.page.id.as_str()).collect();
    assert_eq!(layouts, ["l1", "l2", "l3", "l4", "l5", "l6"]);
    let [slide] = &deck.slides[..] else {
        panic!("{} slides", deck.slides.len())
    };
    assert_eq!(
        (slide.page.id.as_str(), slide.layout, slide.master),
        ("s1", Some(0), Some(0))
    );

    // The title takes its frame and size from the layout, its font from the master.
    let title = slide
        .page
        .elements
        .iter()
        .find(|e| e.id == "title")
        .unwrap();
    let frame = [1_524_000, 1_122_363, 9_144_000, 2_387_600];
    assert_eq!(title.frame, Sourced::new(frame, Source::Layout));
    let Content::Text(paragraphs) = &title.content else {
        panic!("the title holds no text")
    };
    let style = &paragraphs[0].style;
    assert_eq!(style.size, Sourced::new(6000, Source::Layout));
    assert_eq!(
        style.font,
        Sourced::new("+major".to_owned(), Source::Master)
    );
    assert_eq!(deck.masters[0].fonts.as_ref().unwrap().major, "Arial");
}
