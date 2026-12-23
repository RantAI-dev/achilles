#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
//! The first content of a deck (docs/slides.md): an empty document takes the seed and nothing
//! else, and no later update writes new blocks as the seed's client.

mod support;

use achilles_crdt::HandlerViolation;
use achilles_slides::SEED;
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
    let other = [
        ("another deck", deck()),
        ("one setting", resized(&Client::new(CLIENT, &[]))),
        ("the seed and more", {
            let client = Client::new(CLIENT, SEED);
            let more = resized(&client);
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
    assert_eq!(room.run(SEED).err(), None, "sent again");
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
