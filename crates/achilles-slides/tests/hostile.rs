#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Broken and cut updates never panic. What the room takes of them it can also read again.

mod support;

use std::collections::BTreeSet;

use achilles_crdt::ChangeRecorder;
use achilles_crdt::CrdtAssetHandler;
use serde_json::json;
use support::{Base, Room, any, base, element_entries, make, page_entries, paragraph, run_of};
use yrs::types::Attrs;
use yrs::updates::decoder::Decode;
use yrs::{Map, Text, Update, Xml, XmlElementPrelim, XmlFragment};

/// Updates that between them hold every kind of block a client sends.
fn honest(base: &Base) -> Vec<Vec<u8>> {
    let client = base.client();
    let structure = client.edit(|txn, roots| {
        roots.images.insert(txn, "img2", any(&support::picture(2)));
        make(txn, &roots.pages, "n1", page_entries("slide"));
        let elements = roots.elements(txn, "s1");
        make(txn, &elements, "n2", element_entries("table", false));
    });
    let text = client.edit(|txn, roots| {
        let body = roots.body(txn, "e1");
        let line = paragraph(txn, &body, 0);
        line.insert_attribute(txn, "align", "right");
        line.push_back(txn, XmlElementPrelim::empty("hardBreak"));
        let run = run_of(txn, &line);
        run.insert(txn, 2, "é🙂");
        let size = Attrs::from([("size".into(), any(&json!({"value": 1200})))]);
        run.format(txn, 0, 3, size);
    });
    let removal = client.edit(|txn, roots| {
        roots.body(txn, "e1").remove_range(txn, 0, 1);
        roots.element(txn, "s1", "h1").remove(txn, "frame");
    });
    vec![structure, text, removal]
}

/// The room pipeline for bytes that may be anything. A refusal leaves the room as it was.
fn feed(base: &Base, room: &mut Room, bytes: &[u8], case: &str) {
    let before = (room.snapshot(), room.structure());
    if room.check(bytes).is_err() {
        assert_eq!((room.snapshot(), room.structure()), before, "{case}");
        return;
    }
    let Ok(update) = Update::decode_v1(bytes) else {
        return;
    };
    let mut recorder = ChangeRecorder::start(&room.doc, room.handler.roots());
    if recorder.apply(&room.doc, update).is_err() {
        let next = room.run(&base.probe());
        assert_eq!(next, Ok(BTreeSet::new()), "{case}: after a refused apply");
        return;
    }
    let changes = recorder.finish();
    let taken = room
        .handler
        .validate_changes(&room.doc, &changes, &mut *room.state);
    if taken.is_ok() {
        let again = Room::load(&room.snapshot());
        assert!(!again.poisoned(), "{case}: taken, and refused when stored");
        assert_eq!(room.structure(), again.structure(), "{case}");
    }
}

/// The room that has taken the updates before `n`, as stored bytes.
fn before(base: &Base, updates: &[Vec<u8>], n: usize) -> Vec<u8> {
    let mut room = base.room();
    for update in &updates[..n] {
        room.run(update).unwrap();
    }
    room.snapshot()
}

#[test]
fn a_cut_update_never_panics() {
    let base = base();
    let updates = honest(&base);
    for (n, update) in updates.iter().enumerate() {
        let stored = before(&base, &updates, n);
        for length in 0..update.len() {
            let mut room = Room::load(&stored);
            feed(
                &base,
                &mut room,
                &update[..length],
                &format!("{n} cut at {length}"),
            );
        }
    }
}

#[test]
fn a_changed_byte_never_panics() {
    let base = base();
    let updates = honest(&base);
    for (n, update) in updates.iter().enumerate() {
        let stored = before(&base, &updates, n);
        for at in 0..update.len() {
            for mask in [0x01, 0x04, 0x20, 0x80, 0xff] {
                let mut bytes = update.clone();
                bytes[at] ^= mask;
                let mut room = Room::load(&stored);
                feed(
                    &base,
                    &mut room,
                    &bytes,
                    &format!("{n}: byte {at} ^ {mask:#x}"),
                );
            }
        }
    }
}
