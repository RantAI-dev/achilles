#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The bound on what one update may cost: the actions here stay below it, and an update past the
//! bound leaves the room as it was.

mod support;

use std::sync::Arc;

use achilles_crdt::{CrdtAssetHandler, HandlerViolation, WireUpdate};
use achilles_slide_codec::limits::{
    MAX_BLOCKS, MAX_LIVE_COLS, MAX_LIVE_ROWS, WRITE_MAX_TRANSACTION_BYTES,
};
use achilles_slides::{SlidesHandler, lengthen_lists};
use serde_json::json;
use support::*;
use yrs::types::Attrs;
use yrs::undo::{Options as UndoOptions, UndoManager};
use yrs::{Map, Text, XmlFragment, XmlTextPrelim};

/// The deck with a text `e1` of as many paragraphs as a body takes, nearly full of text.
fn full_body() -> Vec<u8> {
    let server = Client::new(SERVER, &deck());
    server.edit(|txn, roots| {
        let body = roots.body(txn, "e1");
        for _ in 1..1_000 {
            let line = add_paragraph(txn, &body);
            line.push_back(txn, XmlTextPrelim::new("a".repeat(30)));
        }
    });
    state_of(&server.doc)
}

/// The room of a document whose block lists are as long as any may be.
fn large(bytes: &[u8]) -> Room {
    let mut room = Room::load(bytes);
    let longest = u32::try_from(MAX_BLOCKS).unwrap();
    lengthen_lists(&mut *room.state, longest);
    room
}

fn taken(room: &mut Room, update: &[u8], case: &str) {
    assert_eq!(room.run(update).err(), None, "{case}");
}

/// What one person does to every paragraph of `e1` from the `first` on, `step` apart.
fn type_into(client: &Client, first: u32, step: usize) -> Vec<u8> {
    client.edit(|txn, roots| {
        let body = roots.body(txn, "e1");
        for at in (first..body.len(txn)).step_by(step) {
            let line = paragraph(txn, &body, at);
            let run = run_of(txn, &line);
            let middle = run.len(txn) / 2;
            run.insert(txn, middle, "x");
        }
    })
}

#[test]
fn a_paste_of_a_whole_transaction_passes() {
    let bytes = deck();
    let client = Client::new(CLIENT, &bytes);
    let update = client.edit(|txn, roots| {
        let elements = roots.elements(txn, "s1");
        for n in 0..16 {
            let name = format!("paste{n}");
            let element = make(txn, &elements, &name, element_entries("text", false));
            let line = paragraph(txn, &body_at(txn, &element, "body"), 0);
            line.push_back(txn, XmlTextPrelim::new("a".repeat(32_000)));
        }
    });
    assert!(update.len() > WRITE_MAX_TRANSACTION_BYTES * 9 / 10);
    assert!(update.len() <= WRITE_MAX_TRANSACTION_BYTES);
    taken(&mut large(&bytes), &update, "paste");
}

#[test]
fn a_delete_and_its_undo_pass() {
    let bytes = full_body();
    let client = Client::new(CLIENT, &bytes);
    let mut undo = UndoManager::<()>::with_options(UndoOptions {
        capture_timeout_millis: 0,
        ..UndoOptions::default()
    });
    undo.expand_scope(&client.doc, &client.roots.pages);
    undo.include_origin(EDIT);
    let mut room = large(&bytes);

    let slide = client.edit(|txn, roots| {
        let slide = roots.page(txn, "s1");
        slide.insert(txn, "deleted", true);
    });
    taken(&mut room, &slide, "delete a slide");
    let text = client.edit(|txn, roots| {
        let body = roots.body(txn, "e1");
        let count = body.len(txn);
        body.remove_range(txn, 0, count);
    });
    taken(&mut room, &text, "delete its text");
    for case in ["undo the text", "undo the slide"] {
        undo.undo_blocking();
        let sent = client.drain();
        assert_eq!(sent.len(), 1, "{case}");
        taken(&mut room, &sent[0], case);
    }
}

#[test]
fn a_format_over_a_full_body_passes() {
    let bytes = full_body();
    let client = Client::new(CLIENT, &bytes);
    let update = client.edit(|txn, roots| {
        let body = roots.body(txn, "e1");
        for at in 0..body.len(txn) {
            let line = paragraph(txn, &body, at);
            let run = run_of(txn, &line);
            // Inside the run, so that both of its ends are cut.
            let inner = run.len(txn) - 2;
            let bold = Attrs::from([(Arc::from("bold"), any(&json!({})))]);
            run.format(txn, 1, inner, bold);
        }
    });
    taken(&mut large(&bytes), &update, "format");
}

#[test]
fn three_people_who_were_offline_all_pass() {
    let bytes = full_body();
    let people = [(CLIENT, 0), (OTHER, 1), (45, 2)];
    let updates = people.map(|(id, first)| type_into(&Client::new(id, &bytes), first, 7));
    let mut room = large(&bytes);
    for (at, update) in updates.iter().enumerate() {
        taken(&mut room, update, &format!("person {at}"));
    }
}

/// The deck with `t1` of 75 rows and 75 columns, and a cell with a fill at every crossing.
fn full_table() -> Vec<u8> {
    let server = Client::new(SERVER, &deck());
    server.edit(|txn, roots| {
        let cells = roots.table(txn, "cells");
        let filled = with(cell_entries(), "fill", val(json!({"type": "none"})));
        for key in ["r1:c1:n1", "r2:c1:n2"] {
            let cell = map_at(txn, &cells, key);
            cell.insert(txn, "fill", any(&json!({"type": "none"})));
        }
        for row in 3..=MAX_LIVE_ROWS {
            let id = format!("r{row}");
            make(txn, &roots.table(txn, "rows"), &id, track_entries());
        }
        for col in 2..=MAX_LIVE_COLS {
            let id = format!("c{col}");
            make(txn, &roots.table(txn, "cols"), &id, track_entries());
        }
        for row in 1..=MAX_LIVE_ROWS {
            for col in 1..=MAX_LIVE_COLS {
                if col > 1 || row > 2 {
                    make(txn, &cells, &format!("r{row}:c{col}:n"), filled.clone());
                }
            }
        }
    });
    state_of(&server.doc)
}

/// A fill over `count` filled cells of the full table, and its undo, each taken by a room whose
/// block lists are `longer`. Each room is built from storage, so no count of it is taken again.
fn fill_and_undo(count: usize, longer: usize) {
    let bytes = full_table();
    let client = Client::new(CLIENT, &bytes);
    let mut undo = UndoManager::<()>::with_options(UndoOptions {
        capture_timeout_millis: 0,
        ..UndoOptions::default()
    });
    undo.expand_scope(&client.doc, &client.roots.pages);
    undo.include_origin(EDIT);
    let room = |bytes: &[u8], longer: usize| {
        let mut room = Room::load(bytes);
        lengthen_lists(&mut *room.state, u32::try_from(longer).unwrap());
        room
    };

    let fill = client.edit(|txn, roots| {
        let cells = roots.table(txn, "cells");
        let keys: Vec<String> = cells.keys(txn).map(str::to_owned).collect();
        assert_eq!(keys.len(), MAX_LIVE_ROWS * MAX_LIVE_COLS);
        for key in &keys[..count] {
            let cell = map_at(txn, &cells, key);
            cell.insert(txn, "fill", any(&json!({"type": "none"})));
        }
    });
    // The longer lists count, so the cases below say something about them.
    let long = cost_of(&mut room(&bytes, longer), &fill);
    let short = cost_of(&mut room(&bytes, 0), &fill);
    assert!(long > short, "{long} {short}");
    let mut first = room(&bytes, longer);
    taken(&mut first, &fill, "fill");
    let filled = first.snapshot();
    undo.undo_blocking();
    let sent = client.drain();
    assert_eq!(sent.len(), 1, "undo");
    taken(&mut room(&filled, longer), &sent[0], "undo");
}

#[test]
fn a_fill_over_every_filled_cell_of_a_full_table_passes_with_long_lists() {
    fill_and_undo(MAX_LIVE_ROWS * MAX_LIVE_COLS, 100_000);
}

/// The places of one transaction by W11.
#[test]
fn a_fill_over_500_filled_cells_passes_in_the_largest_document() {
    fill_and_undo(500, MAX_BLOCKS);
}

#[test]
fn an_update_past_the_bound_leaves_the_room_as_it_was() {
    let bytes = full_body();
    // Above what one small edit costs, far below a letter in every paragraph.
    let handler = SlidesHandler::with_cost_limit(1_000);
    let doc = Room::load(&bytes).doc;
    let state = handler.room_state(&doc);
    let mut room = Room {
        handler,
        doc,
        state,
    };
    let before = (room.snapshot(), room.structure());
    let update = type_into(&Client::new(CLIENT, &bytes), 0, 1);

    assert_eq!(room.check(&update), Err(HandlerViolation::TooCostly));
    assert_eq!((room.snapshot(), room.structure()), before);
    let probe = Client::new(OTHER, &bytes).edit(|txn, roots| {
        let slide = roots.page(txn, "s1");
        slide.insert(txn, "name", "After");
    });
    taken(&mut room, &probe, "the honest update after");
}

/// `HEAVY` of achilles-collab/src/lanes.rs, which is private: past it an apply waits for a slot.
const HEAVY: u64 = 1 << 20;

/// What the handler says `update` costs to apply.
fn cost_of(room: &mut Room, update: &[u8]) -> u64 {
    let wire = WireUpdate::decode(update).unwrap();
    room.handler
        .check_update(&room.doc, &wire, &mut *room.state)
        .unwrap()
}

#[test]
fn a_large_update_costs_more_than_an_ordinary_one() {
    let bytes = full_body();
    let ordinary = type_into(&Client::new(CLIENT, &bytes), 0, 1_000);
    let large_one = type_into(&Client::new(OTHER, &bytes), 0, 1);
    let mut room = large(&bytes);
    let ordinary = cost_of(&mut room, &ordinary);
    let large_one = cost_of(&mut room, &large_one);
    assert!(ordinary < large_one, "{ordinary} {large_one}");
    assert!(ordinary < HEAVY, "{ordinary}");
}
