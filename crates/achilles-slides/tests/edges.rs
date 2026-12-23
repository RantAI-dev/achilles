#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What a room does around the rules: references, updates it has seen, a stored document that
//! breaks a rule, and what the handler does not do yet.

mod support;

use std::collections::BTreeSet;
use std::task::{Context, Poll, Waker};

use achilles_crdt::{BlobCheckError, CompactionExtractor, CrdtAssetHandler};
use achilles_slide_codec::limits::{MAX_DOCUMENT_BYTES, MAX_UPDATE_BYTES};
use achilles_slides::SlidesHandler;
use serde_json::json;
use support::encoder::{BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use support::{CLIENT, Client, Room, S, any, base, blob, id_of, map_at, paragraph, run_of};
use yrs::types::Attrs;
use yrs::{Map, Text, Transact};

/// Two people can leave a reference without its target honestly, so only its form is checked.
#[test]
fn a_reference_to_what_is_not_there_passes() {
    let base = base();
    let update = base.edit(|txn, roots| {
        let element = roots.element(txn, "s1", "p1");
        element.insert(txn, "group", "nogroup");
        element.insert(txn, "image", "noimage");
        element.insert(txn, "link", any(&json!({"page": "nopage"})));
        element.insert(
            txn,
            "stroke",
            any(&json!({"type": "solid", "color": {"c": "dk1"}, "width": 1})),
        );
        roots.page(txn, "s1").insert(txn, "parent", "nolayout");
        let cell = map_at(txn, &roots.table(txn, "cells"), "r1:c1:n1");
        cell.insert(txn, "spanTo", any(&json!(["nor", "noc"])));
        let fill = json!({"type": "image", "image": "noimage"});
        roots
            .element(txn, "s1", "sh1")
            .insert(txn, "fill", any(&fill));
        let body = roots.body(txn, "e1");
        let run = run_of(txn, &paragraph(txn, &body, 0));
        let link = Attrs::from([("link".into(), any(&json!({"page": "nopage"})))]);
        run.format(txn, 0, 5, link);
    });
    base.accepted(&update, "references to nothing");
}

#[test]
fn the_empty_update_and_one_seen_before_change_nothing() {
    let base = base();
    base.accepted(&[0, 0], "the empty update");
    let update = base.edit(|txn, roots| {
        roots.page(txn, "s1").insert(txn, "name", "Plan");
    });
    let mut room = base.room();
    room.run(&update).unwrap();
    let before = (room.snapshot(), room.structure());
    assert_eq!(room.run(&update), Ok(BTreeSet::new()));
    assert_eq!((room.snapshot(), room.structure()), before);
}

#[test]
fn a_check_that_nothing_followed_is_forgotten() {
    let base = base();
    let update = base.edit(|txn, roots| {
        roots.page(txn, "s1").insert(txn, "name", "Plan");
    });
    let mut room = base.room();
    room.check(&update).unwrap();
    assert_eq!(room.check(&update), Ok(()));
    assert_eq!(room.run(&update), Ok(BTreeSet::new()));
}

/// A stored document that breaks a rule is never trusted.
#[test]
fn a_document_that_breaks_a_rule_poisons_the_room() {
    let base = base();
    let client = base.client();
    client.edit(|txn, roots| {
        roots.page(txn, "s1").insert(txn, "colour", "red");
    });
    let mut room = Room::load(&support::state_of(&client.doc));
    assert!(room.poisoned());
    assert_eq!(room.check(&base.probe()), Err(S));
    assert_eq!(room.check(&[0, 0]), Err(S));
}

#[test]
fn a_document_that_collects_nothing_poisons_the_room() {
    let options = yrs::Options {
        skip_gc: true,
        offset_kind: yrs::OffsetKind::Utf16,
        ..yrs::Options::default()
    };
    assert!(Room::of(yrs::Doc::with_options(options)).poisoned());
    assert!(!Room::empty().poisoned());
}

/// New types that sit in each other in a ring resolve to no place, and end.
#[test]
fn new_types_that_hold_each_other_are_refused() {
    let base = base();
    let ring = |length: u32| {
        let blocks = (0..length)
            .map(|n| {
                let parent = (CLIENT, (n + 1) % length);
                RawBlock::item(BlockSpec::child(parent, ContentSpec::TypeOther(1)))
            })
            .collect();
        UpdateSpec::one_client(CLIENT, 0, blocks).encode()
    };
    base.refused(&ring(1), "its own parent");
    base.refused(&ring(2), "each other");
    base.refused(&ring(20_000), "a long ring");
}

#[test]
fn an_update_under_a_value_is_refused() {
    let base = base();
    let client = base.client();
    let entry = {
        let txn = client.doc.transact();
        id_of(&client.roots.element(&txn, "s1", "e1"))
    };
    // The clock of the element is followed by the value of its first key.
    let value = (entry.0, entry.1 + 1);
    let block = RawBlock::item(BlockSpec::child(value, ContentSpec::TypeOther(1)));
    let update = UpdateSpec::one_client(CLIENT, 0, vec![block]).encode();
    base.refused(&update, "a child of a value");
}

#[test]
fn an_update_with_a_gap_is_refused() {
    let base = base();
    let client = base.client();
    let write = |name: &'static str| {
        client.edit(|txn, roots| {
            roots.page(txn, "s1").insert(txn, "name", name);
        })
    };
    let _lost = write("One");
    base.refused(&write("Two"), "an update whose predecessor is missing");
}

#[test]
fn bytes_that_are_no_update_are_refused() {
    let base = base();
    let mut room = base.room();
    for bytes in [&[][..], &[1], &[0xff, 0xff, 0xff, 0xff, 0xff, 0xff]] {
        assert_eq!(room.check(bytes), Err(S), "{bytes:?}");
    }
}

#[test]
fn what_is_not_built_yet_says_no() {
    let handler = SlidesHandler::new();
    let base = base();
    assert!(handler.extract(&base.room().doc).is_err());

    let limits = handler.limits();
    assert_eq!(limits.max_update_bytes, MAX_UPDATE_BYTES);
    assert_eq!(limits.max_document_bytes, MAX_DOCUMENT_BYTES);

    let answer = |ids: BTreeSet<uuid::Uuid>| {
        let mut check = handler.check_blobs(blob(9), &ids);
        match check.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(answer) => answer,
            Poll::Pending => panic!("nothing is asked"),
        }
    };
    assert!(answer(BTreeSet::new()).is_ok());
    assert!(matches!(
        answer(BTreeSet::from([blob(1)])),
        Err(BlobCheckError::NotInOrg)
    ));
}

#[test]
fn a_new_picture_is_named_for_the_blob_check() {
    let base = base();
    let update = Client::new(CLIENT, &base.bytes).edit(|txn, roots| {
        roots.images.insert(txn, "img2", any(&support::picture(2)));
    });
    assert_eq!(base.room().run(&update), Ok(BTreeSet::from([blob(2)])));
}

/// A block the sender collected carries no content, so its delete has to come with it.
#[test]
fn a_collected_block_comes_with_its_delete() {
    let base = base();
    let gone = || UpdateSpec::one_client(CLIENT, 0, vec![RawBlock::gc(1)]);
    base.refused(&gone().encode(), "a collected block nobody deleted");
    let deleted = gone().with_deletes(vec![(CLIENT, vec![(0, 1)])]);
    base.accepted(&deleted.encode(), "a collected block and its delete");
}
