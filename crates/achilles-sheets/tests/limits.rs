#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance (W4-6 PR 1, handler behaviours 1, 6, 7 and 10): every limit at the limit and one past
//! it, the block estimate, and the cost of one edit. Big documents are loaded as stored ones, so
//! only the update under test goes through the room. Written before the build; do not edit to make
//! a test pass.

mod support;

use achilles_crdt::{
    CompactionExtractor, CrdtAssetHandler, HandlerLimits, HandlerViolation, RootKind,
};
use achilles_sheet_codec::limits;
use achilles_sheets::{SheetsHandler, block_recounts, reset_block_recounts, reset_steps, steps};
use support::*;

const NODES: HandlerViolation = HandlerViolation::TooManyNodes;
const TABLE: HandlerViolation = HandlerViolation::TableTooLarge;
const LONG: HandlerViolation = HandlerViolation::TextTooLong;

/// Items per batch of the big documents: below the limit, so one more item fits.
const BATCH: usize = 8_000;

#[test]
fn the_limits_are_those_of_the_plan() {
    assert_eq!(
        SheetsHandler::new().limits(),
        HandlerLimits {
            max_update_bytes: 1_048_576,
            max_document_bytes: 16_777_216,
        }
    );
    assert_eq!(SheetsHandler::new().block_limits(), (500_000, 30_000));
    let mut roots = SheetsHandler::new().roots().to_vec();
    roots.sort_by_key(|(name, _)| *name);
    assert_eq!(
        roots,
        [
            ("names", RootKind::Map),
            ("order", RootKind::Array),
            ("settings", RootKind::Map),
            ("sheets", RootKind::Map),
            ("styles", RootKind::Map),
        ]
    );
    let counts = [
        (limits::MAX_UPDATE_BYTES, 1_048_576),
        (limits::MAX_DOCUMENT_BYTES, 16_777_216),
        (limits::MAX_BLOCKS, 500_000),
        (limits::MAX_CELLS, 250_000),
        (limits::MAX_CELL_STYLES, 250_000),
        (limits::MAX_PROPS, 250_000),
        (limits::MAX_AXIS_IDS, 500_000),
        (limits::MAX_DELETED_IDS, 500_000),
        (limits::MAX_MERGES, 10_000),
        (limits::MAX_STYLES, 4_000),
        (limits::MAX_NAMES, 2_000),
        (limits::MAX_SHEET_ROWS, 200_000),
        (limits::MAX_SHEET_COLS, 16_384),
        (limits::MAX_ORDER, 200),
        (limits::MAX_SHEETS, 1_000),
        (limits::MAX_BATCH_ITEMS, 8_192),
    ];
    for (constant, expected) in counts {
        assert_eq!(constant, expected);
    }
}

/// `first` reaches the limit and is accepted, `second` passes it and is refused.
fn reaches(bytes: &[u8], first: Draft, second: Draft, expected: HandlerViolation) -> Room {
    let mut room = Room::load(bytes);
    assert_eq!(room.run(&first.bytes()), Ok(()), "at the limit");
    let at_limit = room.snapshot();
    assert_eq!(room.run(&second.bytes()), Err(expected), "one past");
    Room::load(&at_limit)
}

/// The update `n` (0 or 1) of the client under test: one item at the end of `list`.
fn item(list: &List, n: u32, content: ContentSpec) -> Draft {
    let mut draft = Draft::new(CLIENT + u64::from(n));
    draft.append(&mut list.clone(), content);
    draft
}

fn keys(prefix: &str, count: usize, value: AnySpec) -> Vec<AnySpec> {
    (0..count)
        .map(|i| entry(&format!("{prefix}{i}:c1"), value.clone()))
        .collect()
}

fn sheet(id: &str) -> SheetSpec {
    let mut spec = SheetSpec::new(id, 1, 1);
    spec.batch = BATCH;
    spec
}

fn unrelated() -> Draft {
    let mut draft = Draft::new(99);
    draft.root_key("settings", "locale", one(text("en-GB")));
    draft
}

#[test]
fn cells_up_to_250_000() {
    let mut spec = sheet("s1");
    spec.cells = keys("k", limits::MAX_CELLS - 1, int(1));
    let built = build(&[spec], &[]);
    let list = &built.sheets[0].batches[CELLS];
    let write = |n| item(list, n, one(entry(&format!("n{n}:c1"), int(1))));
    let mut room = reaches(&built.bytes, write(0), write(1), NODES);
    assert_eq!(
        room.run(&unrelated().bytes()),
        Ok(()),
        "an edit that adds no cell"
    );
    // A write over a cell at the limit: one entry out, one in.
    let first = built.sheets[0].first[CELLS];
    let mut replace = item(list, 1, one(entry("k0:c1", int(2))));
    replace.delete((first.0, first.1 + 1), 1);
    assert_eq!(room.run(&replace.bytes()), Ok(()), "a replaced cell");
}

#[test]
fn cell_styles_up_to_250_000() {
    let mut spec = sheet("s1");
    spec.cell_styles = keys("k", limits::MAX_CELL_STYLES - 1, text("st1"));
    let built = build(&[spec], &[]);
    let list = &built.sheets[0].batches[CELL_STYLES];
    let write = |n| item(list, n, one(entry(&format!("n{n}:c1"), text("st1"))));
    reaches(&built.bytes, write(0), write(1), NODES);
}

#[test]
fn row_and_column_props_up_to_250_000_together() {
    let props = |count: usize| -> Vec<AnySpec> {
        (0..count)
            .map(|i| entry(&format!("p{i}"), map(&[])))
            .collect()
    };
    let mut spec = sheet("s1");
    spec.row_props = props(125_000);
    spec.col_props = props(limits::MAX_PROPS - 125_001);
    let built = build(&[spec], &[]);
    let write = |which: usize, n| {
        item(
            &built.sheets[0].batches[which],
            n,
            one(entry("new", map(&[]))),
        )
    };
    reaches(
        &built.bytes,
        write(COL_PROPS, 0),
        write(ROW_PROPS, 1),
        NODES,
    );
}

#[test]
fn a_sheet_holds_200_000_rows_and_16_384_columns() {
    for (which, limit) in [
        (ROWS, limits::MAX_SHEET_ROWS),
        (COLS, limits::MAX_SHEET_COLS),
    ] {
        let mut spec = sheet("s1");
        if which == ROWS {
            spec.rows = series("r", limit - 1);
        } else {
            spec.cols = series("c", limit - 1);
        }
        let built = build(&[spec], &[]);
        let list = &built.sheets[0].batches[which];
        let write = |n| item(list, n, one(text(&format!("n{n}"))));
        reaches(&built.bytes, write(0), write(1), TABLE);
    }
}

#[test]
fn axis_ids_of_a_workbook_up_to_500_000() {
    // Three sheets of one column each.
    let rows = |id: &str, count: usize| {
        let mut spec = sheet(id);
        spec.rows = series("r", count);
        spec
    };
    let built = build(
        &[
            rows("s1", 200_000),
            rows("s2", 200_000),
            rows("s3", limits::MAX_AXIS_IDS - 400_000 - 3 - 1),
        ],
        &[],
    );
    let list = &built.sheets[2].batches[ROWS];
    let write = |n| item(list, n, one(text(&format!("n{n}"))));
    reaches(&built.bytes, write(0), write(1), NODES);
}

#[test]
fn deleted_ids_up_to_500_000() {
    let mut spec = sheet("s1");
    spec.deleted_rows = vec!["a".to_owned(); limits::MAX_DELETED_IDS - 1];
    let built = build(&[spec], &[]);
    let list = &built.sheets[0].batches[DELETED_ROWS];
    let write = |n| item(list, n, one(text("a")));
    reaches(&built.bytes, write(0), write(1), NODES);
}

#[test]
fn merges_of_a_workbook_up_to_10_000() {
    let merged = |id: &str, count: usize| {
        let mut spec = sheet(id);
        spec.merges = (0..count)
            .map(|i| (format!("m{i}:c1"), format!("m{i}:c1")))
            .collect();
        spec
    };
    let built = build(&[merged("s1", 5_000), merged("s2", 4_999)], &[]);
    let write = |sheet: usize, n: u32| {
        let mut draft = Draft::new(CLIENT + u64::from(n));
        draft.key(
            built.sheets[sheet].merges,
            &format!("n{n}:c1"),
            one(text("r1:c1")),
        );
        draft
    };
    reaches(&built.bytes, write(1, 0), write(0, 1), NODES);
}

#[test]
fn styles_up_to_4_000_and_names_up_to_2_000() {
    for (root, limit, value) in [
        ("styles", limits::MAX_STYLES, map(&[])),
        ("names", limits::MAX_NAMES, text("=1")),
    ] {
        let mut draft = Draft::new(SERVER);
        for i in 0..limit - 1 {
            draft.root_key(root, &format!("n{i}"), one(value.clone()));
        }
        let write = |key: &str, client: u64| {
            let mut draft = Draft::new(client);
            draft.root_key(root, key, one(value.clone()));
            draft
        };
        reaches(
            &draft.bytes(),
            write("last", CLIENT),
            write("past", CLIENT + 1),
            NODES,
        );
    }
}

#[test]
fn the_tab_order_holds_200_ids() {
    let mut draft = Draft::new(SERVER);
    let mut order = List::root("order");
    let ids = series("s", limits::MAX_ORDER - 1);
    draft.append(&mut order, any(ids.iter().map(|id| text(id)).collect()));
    let write = |n| item(&order, n, one(text(&format!("n{n}"))));
    reaches(&draft.bytes(), write(0), write(1), TABLE);
}

#[test]
fn a_workbook_holds_1_000_sheets() {
    let mut draft = Draft::new(SERVER);
    for i in 0..limits::MAX_SHEETS - 1 {
        add_sheet(&mut draft, &SheetSpec::new(&format!("s{i}"), 0, 0));
    }
    let write = |n: u32| {
        let mut draft = Draft::new(CLIENT + u64::from(n));
        add_sheet(&mut draft, &SheetSpec::new(&format!("n{n}"), 0, 0));
        draft
    };
    reaches(&draft.bytes(), write(0), write(1), NODES);
}

#[test]
fn a_batch_holds_8_192_items() {
    let mut spec = sheet("s1");
    spec.batch = limits::MAX_BATCH_ITEMS;
    spec.cells = keys("k", limits::MAX_BATCH_ITEMS - 1, int(1));
    spec.rows = series("r", limits::MAX_BATCH_ITEMS - 1);
    let built = build(&[spec], &[]);
    let cells = &built.sheets[0].batches[CELLS];
    let write = |n| item(cells, n, one(entry(&format!("n{n}:c1"), int(1))));
    reaches(&built.bytes, write(0), write(1), TABLE);
    // A batch inside a batch is one item of it.
    let rows = &built.sheets[0].batches[ROWS];
    reaches(
        &built.bytes,
        item(rows, 0, ARRAY_TYPE),
        item(rows, 1, one(text("n1"))),
        TABLE,
    );

    let base = base();
    let new_batch = |count: usize| {
        let mut draft = Draft::new(CLIENT);
        let batch = draft.append(&mut base.sheet.lists[ROWS].clone(), ARRAY_TYPE);
        let ids = series("n", count);
        draft.child(batch, any(ids.iter().map(|id| text(id)).collect()));
        draft.bytes()
    };
    assert_eq!(base.room().run(&new_batch(8_192)), Ok(()));
    assert_eq!(base.room().run(&new_batch(8_193)), Err(TABLE));
}

#[test]
fn batches_nest_at_most_32_deep() {
    let base = base();
    let nested = |levels: usize| {
        let mut draft = Draft::new(CLIENT);
        let mut batch = base.push(&mut draft, ROWS, ARRAY_TYPE);
        for _ in 1..levels {
            batch = draft.child(batch, ARRAY_TYPE);
        }
        draft.child(batch, one(text("n1")));
        draft.bytes()
    };
    let mut room = base.room();
    assert_eq!(room.run(&nested(32)), Ok(()));
    let ids = &room.project().sheets[0].rows;
    assert!(ids.iter().any(|axis| axis.id == "n1"), "it reads in place");
    assert_eq!(base.room().run(&nested(33)), Err(S));
}

#[test]
fn texts_and_formulas_have_a_length_in_utf_16_units() {
    let base = base();
    let cell = |value: AnySpec| base.value(CELLS, entry("r3:c2", value)).bytes();
    let formula = |units: usize| format!("={}", "1".repeat(units - 1));
    let emoji = "😀".repeat(16_383);
    let cases: Vec<(&str, AnySpec, AnySpec)> = vec![
        ("text", text(&"a".repeat(32_767)), text(&"a".repeat(32_768))),
        (
            "text of two-unit characters",
            text(&format!("{emoji}a")),
            text(&format!("{emoji}😀")),
        ),
        (
            "text after a quote prefix",
            text(&format!("'{}", "a".repeat(32_767))),
            text(&format!("'{}", "a".repeat(32_768))),
        ),
        ("formula", text(&formula(8_192)), text(&formula(8_193))),
        (
            "array formula",
            array(&formula(8_192), "r3:c2"),
            array(&formula(8_193), "r3:c2"),
        ),
    ];
    for (label, at, past) in cases {
        assert_eq!(base.room().run(&cell(at)), Ok(()), "{label}");
        assert_eq!(base.room().run(&cell(past)), Err(LONG), "{label}");
    }
    let name = |units: usize| {
        let mut draft = Draft::new(CLIENT);
        draft.root_key("names", "tax", one(text(&formula(units))));
        draft.bytes()
    };
    assert_eq!(base.room().run(&name(8_192)), Ok(()));
    assert_eq!(base.room().run(&name(8_193)), Err(LONG));
}

#[test]
fn the_search_text_is_cut_at_a_mebibyte_on_a_character() {
    let mut spec = SheetSpec::new("s1", 40, 1);
    let long = "é".repeat(32_767);
    for row in 1..=40 {
        spec = spec.cell(&format!("r{row}:c1"), text(&long));
    }
    let room = Room::load(&build(&[spec], &[]).bytes);
    let found = room.handler.extract(&room.doc).unwrap().text;
    assert!(found.len() <= limits::MAX_SEARCH_TEXT_BYTES);
    assert!(
        found.len() > limits::MAX_SEARCH_TEXT_BYTES - 4,
        "{}",
        found.len()
    );
}

// ---- Behaviour 7: the block estimate

#[test]
fn many_scattered_deletes_are_counted_as_the_blocks_they_leave() {
    // yrs copies the rest of the block at each split, so a full batch is too slow here.
    const ENTRIES: usize = 2_000;
    let mut spec = sheet("s1");
    spec.cells = keys("k", ENTRIES, int(1));
    let built = build(&[spec], &[]);
    let first = built.sheets[0].first[CELLS];
    let mut draft = Draft::new(CLIENT);
    for i in 0..(ENTRIES as u32 / 2) {
        draft.delete((first.0, first.1 + 1 + 2 * i), 1);
    }
    let update = draft.bytes();
    let before = block_count(&loaded(&built.bytes));
    let twin = loaded(&built.bytes);
    yrs::Transact::transact_mut(&twin)
        .apply_update(yrs::updates::decoder::Decode::decode_v1(&update).unwrap())
        .unwrap();
    let after = block_count(&twin);
    assert!(after > before + 1_500, "{before} -> {after}");

    let room = |max: usize| {
        let handler = SheetsHandler::with_block_limits(max, 0);
        Room::of(handler, loaded(&built.bytes))
    };
    reset_block_recounts();
    assert_eq!(room(before + 1_000).run(&update), Err(NODES));
    assert!(block_recounts() >= 1);
    assert_eq!(room(after + 10).run(&update), Ok(()));
}

/// Appends by one client, each a block of its own on the wire that the document merges into one.
fn appends(base: &Base, count: u32) -> Vec<Vec<u8>> {
    let mut list = base.sheet.batches[CELLS].clone();
    (0..count)
        .map(|clock| {
            let mut draft = Draft::at(CLIENT, clock);
            draft.append(&mut list, one(entry(&format!("n{clock}:c1"), int(1))));
            draft.bytes()
        })
        .collect()
}

#[test]
fn a_recount_clears_an_estimate_that_ran_ahead() {
    let base = base();
    let blocks = block_count(&loaded(&base.bytes));
    let handler = SheetsHandler::with_block_limits(blocks + 100, 0);
    let mut room = Room::of(handler, loaded(&base.bytes));
    reset_block_recounts();
    for (i, update) in appends(&base, 100).iter().enumerate() {
        assert_eq!(room.run(update), Ok(()), "append {i}");
    }
    assert!(block_recounts() >= 1);
}

#[test]
fn between_two_recounts_an_estimate_past_the_limit_refuses() {
    let base = base();
    let blocks = block_count(&loaded(&base.bytes));
    let handler = SheetsHandler::with_block_limits(blocks + 10, 1_000_000);
    let mut room = Room::of(handler, loaded(&base.bytes));
    reset_block_recounts();
    let refused = appends(&base, 20)
        .iter()
        .map(|update| room.run(update))
        .find(Result::is_err);
    assert_eq!(refused, Some(Err(NODES)));
    assert_eq!(block_recounts(), 1);
}

// ---- Behaviour 6: the cost of one edit

/// The steps of one edit in a sheet of `rows` by 100 cells, in batches of 256.
fn edit_steps(rows: usize) -> usize {
    let mut spec = SheetSpec::new("s1", rows, 100);
    spec.batch = 256;
    for row in 1..=rows {
        for col in 1..=100 {
            spec.cells.push(entry(&format!("r{row}:c{col}"), int(1)));
        }
    }
    let built = build(&[spec], &[]);
    let ids = &built.sheets[0];
    let mut draft = Draft::new(CLIENT);
    draft.delete((ids.first[CELLS].0, ids.first[CELLS].1 + 1), 1);
    draft.append(&mut ids.batches[CELLS].clone(), one(entry("r1:c1", int(2))));
    draft.append(&mut ids.batches[DELETED_ROWS].clone(), one(text("r2")));
    let mut room = Room::load(&built.bytes);
    reset_steps();
    assert_eq!(room.run(&draft.bytes()), Ok(()));
    steps()
}

#[test]
fn the_cost_of_an_edit_does_not_grow_with_the_sheet() {
    let small = edit_steps(20);
    let big = edit_steps(2_000);
    assert!(small > 0, "the handler counts its steps");
    assert!(big <= small + 300 && big <= 2_000, "{small} -> {big}");
}
