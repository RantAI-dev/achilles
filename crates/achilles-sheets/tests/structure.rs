#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance (W4-6 PR 1, handler behaviours 4, 5 and 8): the seed rules (D6), structure that is
//! never deleted (D3a), and a loaded document that breaks a rule. Written before the build; do not
//! edit to make a test pass.

mod support;

use achilles_crdt::{CrdtAssetHandler, WireUpdate};
use achilles_sheets::{SEED, SheetsHandler};
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Doc, OffsetKind, Options, Transact, Update};

/// The seed with one delete range added: it ends in its empty delete set.
fn seed_with_a_delete(clock: u8, len: u8) -> Vec<u8> {
    let (last, blocks) = SEED.split_last().unwrap();
    assert_eq!(*last, 0, "the seed has no delete set");
    let mut bytes = blocks.to_vec();
    // One client (1), one range.
    bytes.extend([1, 1, 1, clock, len]);
    bytes
}

/// A complete write that needs nothing else: a locale.
fn locale(client: u64, clock: u32) -> Vec<u8> {
    let mut draft = Draft::at(client, clock);
    draft.root_key("settings", "locale", one(text("en-US")));
    draft.bytes()
}

fn seed_end() -> u32 {
    WireUpdate::decode(SEED).unwrap().end_clock(1).unwrap()
}

#[test]
fn an_empty_document_takes_the_seed_and_nothing_else() {
    let first = WireUpdate::decode(SEED).unwrap();
    assert_eq!(first.end_clock(1).map(|end| end > 0), Some(true));
    let mut as_client_one = Draft::new(1);
    add_sheet(&mut as_client_one, &SheetSpec::new("s1", 2, 2));
    let base = base();
    let other_first: Vec<(&str, Vec<u8>)> = vec![
        ("a setting of another client", locale(CLIENT, 0)),
        ("a setting of client 1", locale(1, 0)),
        ("another sheet by client 1", as_client_one.bytes()),
        ("a whole stored document", base.bytes.clone()),
        (
            "the seed and another write in one update",
            yrs::merge_updates_v1([SEED, locale(CLIENT, 0).as_slice()]).unwrap(),
        ),
        ("the seed with a delete", seed_with_a_delete(0, 1)),
    ];
    for (label, bytes) in other_first {
        let mut room = Room::empty();
        let before = room.snapshot();
        assert_eq!(room.check(&bytes), Err(S), "{label}");
        assert_eq!(room.snapshot(), before, "{label}");
        assert_eq!(room.run(SEED), Ok(()), "{label}: the seed after");
    }
    let mut room = Room::empty();
    assert_eq!(room.run(SEED), Ok(()));
    assert_eq!(
        room.run(&locale(CLIENT, 0)),
        Ok(()),
        "the next client after the seed"
    );
}

#[test]
fn after_the_seed_client_one_writes_nothing_new() {
    let mut room = Room::empty();
    room.run(SEED).unwrap();
    let before = room.snapshot();
    assert_eq!(
        room.check(&locale(1, seed_end())),
        Err(S),
        "a new block of client 1"
    );
    assert_eq!(room.snapshot(), before);
    assert_eq!(
        room.run(&locale(CLIENT, 0)),
        Ok(()),
        "the same write by another client"
    );

    // Sending the seed again, also after edits, changes nothing and is not an error.
    let after_edit = room.snapshot();
    assert_eq!(room.run(SEED), Ok(()), "the seed again");
    assert_eq!(room.snapshot(), after_edit);

    // The same after a reload.
    let mut reloaded = Room::load(&after_edit);
    assert_eq!(
        reloaded.check(&locale(1, seed_end())),
        Err(S),
        "after a reload"
    );
    assert_eq!(reloaded.run(SEED), Ok(()), "the seed after a reload");
}

#[test]
fn an_imported_document_takes_no_seed() {
    let base = base();
    let mut room = base.room();
    let before = room.snapshot();
    assert_eq!(room.check(SEED), Err(S));
    assert_eq!(room.snapshot(), before);
    assert_eq!(room.run(&base.probe()), Ok(()));
    let mut room = base.room();
    assert_eq!(
        room.check(&locale(1, 0)),
        Err(S),
        "client 1 on an imported document"
    );
    assert_eq!(room.run(&locale(SERVER + 100, 0)), Ok(()));
}

#[test]
fn a_gc_block_is_refused() {
    let base = base();
    let batch = |content: Option<ContentSpec>| {
        let mut draft = Draft::new(CLIENT);
        match content {
            Some(content) => {
                base.push(&mut draft, CELLS, content);
            }
            None => {
                draft.push(RawBlock::gc(1));
            }
        }
        draft
    };
    base.refused(&batch(None), S, "a GC block");
    base.accepted(
        &batch(Some(ContentSpec::Deleted(1))),
        "a deleted entry in a batch",
    );
}

#[test]
fn a_place_inside_a_deleted_type_is_refused() {
    let base = base();
    for which in [ROWS, CELLS] {
        let draft = |deleted: bool| {
            let mut draft = Draft::new(CLIENT);
            let batch = draft.append(&mut base.sheet.lists[which].clone(), ARRAY_TYPE);
            let value = if which == ROWS {
                text("n1")
            } else {
                entry("r3:c2", int(1))
            };
            draft.child(batch, one(value));
            if deleted {
                draft.delete(batch, 1);
            }
            draft
        };
        base.refused(&draft(true), S, NESTED[which]);
        base.accepted(&draft(false), NESTED[which]);
    }
}

#[test]
fn structure_is_never_deleted() {
    let base = base();
    let delete = |id: Id, len: u32| {
        let mut draft = Draft::new(CLIENT);
        draft.delete(id, len);
        draft
    };
    base.refused(&delete(base.sheet.map, 1), S, "the sheet");
    for (which, id) in base.sheet.nested.into_iter().enumerate() {
        base.refused(&delete(id, 1), S, NESTED[which]);
    }
    for (which, batch) in base.sheet.first.into_iter().enumerate() {
        base.refused(
            &delete(batch, 1),
            S,
            &format!("the batch of {}", NESTED[which]),
        );
    }

    // The five row ids sit right after their batch, and the next batch right after them.
    let rows = (base.sheet.first[ROWS].0, base.sheet.first[ROWS].1 + 1);
    base.refused(&delete(rows, 6), S, "a range from ids into a batch");
    base.refused(
        &delete((rows.0, rows.1 + 3), 3),
        S,
        "a range that ends on a batch",
    );
    base.accepted(&delete(rows, 5), "the ids alone");

    // Several ranges, the structure in the last one.
    let mut draft = delete(rows, 1);
    draft.delete(base.sheet.nested[CELLS], 1);
    base.refused(&draft, S, "one bad range among good ones");

    // Nothing of a refused delete stays: the entries another person wrote are still read.
    let mut room = base.room();
    let before = room.project();
    assert_eq!(before.sheets[0].cells.len(), 2);
    assert_eq!(
        room.check(&delete(base.sheet.first[CELLS], 3).bytes()),
        Err(S)
    );
    assert_eq!(room.project(), before);
}

#[test]
fn a_new_batch_stays() {
    let base = base();
    let mut room = base.room();
    let mut draft = Draft::new(CLIENT);
    let batch = draft.append(&mut base.sheet.lists[CELLS].clone(), ARRAY_TYPE);
    room.run(&draft.bytes()).unwrap();
    let mut delete = Draft::new(CLIENT + 1);
    delete.delete(batch, 1);
    let before = room.snapshot();
    assert_eq!(
        room.check(&delete.bytes()),
        Err(S),
        "a batch made by this room"
    );
    assert_eq!(room.snapshot(), before);
    let reloaded = room.snapshot();
    assert_eq!(
        Room::load(&reloaded).check(&delete.bytes()),
        Err(S),
        "after a reload"
    );
}

#[test]
fn a_whole_sheet_is_deleted_by_its_entries_and_its_tab() {
    let base = base();
    let mut draft = Draft::new(CLIENT);
    draft.delete((SERVER, 0), 1);
    for (which, len) in [(ROWS, 5), (COLS, 3), (CELLS, 2)] {
        let batch = base.sheet.first[which];
        draft.delete((batch.0, batch.1 + 1), len);
    }
    let mut room = base.room();
    assert_eq!(room.run(&draft.bytes()), Ok(()));
    assert_eq!(room.project().sheets, Vec::new());
}

#[test]
fn deleted_content_stands_only_where_a_value_could() {
    let base = base();
    let gone = || ContentSpec::Deleted(1);
    let mut list = Draft::new(CLIENT);
    list.append(&mut base.sheet.lists[CELLS].clone(), gone());
    base.refused(&list, S, "where a batch belongs");

    for key in ["cells", "merges", "rows"] {
        let mut draft = Draft::new(CLIENT);
        draft.key(base.sheet.map, key, gone());
        base.refused(&draft, S, key);
    }
    let mut sheet = Draft::new(CLIENT);
    sheet.root_key("sheets", "s9", gone());
    base.refused(&sheet, S, "where a sheet belongs");

    let mut value = Draft::new(CLIENT);
    value.key(base.sheet.map, "color", gone());
    base.accepted(&value, "a removed colour");
    let mut tab = Draft::new(CLIENT);
    tab.append(&mut base.order.clone(), gone());
    base.accepted(&tab, "a removed tab");
}

#[test]
fn a_new_sheet_brings_all_nine_lists() {
    let base = base();
    for missing in NESTED {
        let mut draft = Draft::new(CLIENT);
        let sheet = draft.root_key("sheets", "s9", MAP_TYPE);
        for key in NESTED.into_iter().filter(|key| *key != missing) {
            let content = if key == "merges" {
                MAP_TYPE
            } else {
                ARRAY_TYPE
            };
            draft.key(sheet, key, content);
        }
        base.refused(&draft, S, &format!("without {missing}"));
    }
    let mut draft = Draft::new(CLIENT);
    let sheet = draft.root_key("sheets", "s9", MAP_TYPE);
    for key in NESTED {
        let content = if key == "merges" {
            MAP_TYPE
        } else {
            ARRAY_TYPE
        };
        draft.key(sheet, key, content);
    }
    base.accepted(&draft, "all nine");
}

#[test]
fn a_sheet_never_gets_a_second_list_or_a_second_map() {
    let base = base();
    for key in NESTED {
        let mut draft = Draft::new(CLIENT);
        let content = if key == "merges" {
            MAP_TYPE
        } else {
            ARRAY_TYPE
        };
        draft.key(base.sheet.map, key, content);
        base.refused(&draft, S, key);
    }
    let mut second = Draft::new(CLIENT);
    add_sheet(&mut second, &SheetSpec::new("s1", 1, 1));
    base.refused(&second, S, "a second map under s1");
    let mut other = Draft::new(CLIENT);
    add_sheet(&mut other, &SheetSpec::new("s9", 1, 1));
    base.accepted(&other, "a map under s9");
}

// ---- Behaviour 8: a loaded document that breaks a rule

/// The base document with one more stored write of client 7.
fn base_and(extra: impl FnOnce(&Base, &mut Draft)) -> (Base, Doc) {
    let base = base();
    let mut draft = Draft::new(7);
    extra(&base, &mut draft);
    let doc = loaded(&base.bytes);
    doc.transact_mut()
        .apply_update(Update::decode_v1(&draft.bytes()).unwrap())
        .unwrap();
    (base, doc)
}

fn assert_poisoned(base: &Base, doc: Doc, case: &str) {
    let mut room = Room::of(SheetsHandler::new(), doc);
    assert_eq!(room.check(&base.probe()), Err(S), "{case}");
    assert_eq!(room.check(&base.probe()), Err(S), "{case}: and stays so");
}

#[test]
fn a_stored_document_that_breaks_a_rule_poisons_the_room() {
    let (base, doc) = base_and(|base, draft| {
        base.push(draft, CELLS, one(entry("r3:c2", text(""))));
    });
    assert_poisoned(&base, doc, "an empty string");
    let (base, doc) = base_and(|_, draft| {
        draft.root("extra", one(int(1)));
    });
    assert_poisoned(&base, doc, "an undeclared root");
    let (base, doc) = base_and(|_, draft| {
        let sheet = draft.root_key("sheets", "s9", MAP_TYPE);
        draft.key(sheet, "rows", ARRAY_TYPE);
    });
    assert_poisoned(&base, doc, "a sheet without its lists");
    let (base, doc) = base_and(|base, draft| {
        draft.key(base.sheet.map, "name", one(text("a/b")));
    });
    assert_poisoned(&base, doc, "a bad name");

    let (base, doc) = base_and(|base, draft| {
        base.push(draft, CELLS, one(entry("r3:c2", int(1))));
    });
    let mut room = Room::of(SheetsHandler::new(), doc);
    assert_eq!(room.run(&base.probe()), Ok(()), "a valid stored document");
}

#[test]
fn a_document_that_keeps_deleted_content_or_counts_bytes_poisons_the_room() {
    let base = base();
    let options = Options {
        skip_gc: true,
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    };
    for (label, doc) in [
        ("skip_gc", Doc::with_options(options)),
        ("byte offsets", Doc::new()),
    ] {
        doc.transact_mut()
            .apply_update(Update::decode_v1(&base.bytes).unwrap())
            .unwrap();
        assert_poisoned(&base, doc, label);
    }
    assert_eq!(SheetsHandler::new().roots().len(), 5);
}
