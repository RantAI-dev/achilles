#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Edges of the schema and of the limits that a looser check would pass unnoticed.

mod support;

use achilles_crdt::HandlerViolation;
use achilles_sheets::SheetsHandler;
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

/// A new sheet whose container has the given type, with its nine nested types.
fn new_sheet(draft: &mut Draft, id: &str, container: ContentSpec) -> Id {
    let sheet = draft.root_key("sheets", id, container);
    for name in NESTED {
        let kind = if name == "merges" {
            MAP_TYPE
        } else {
            ARRAY_TYPE
        };
        draft.key(sheet, name, kind);
    }
    sheet
}

#[test]
fn a_key_a_sheet_does_not_have_is_refused_whatever_its_value() {
    let base = base();
    let set = |key: &str| {
        let mut draft = Draft::new(CLIENT);
        draft.key(base.sheet.map, key, one(text("#00ff00")));
        draft
    };

    base.refused(&set("theme"), S, "an unknown key");
    base.accepted(&set("color"), "the color key");
}

#[test]
fn a_sheet_is_a_map() {
    let base = base();
    let sheet = |container| {
        let mut draft = Draft::new(CLIENT);
        new_sheet(&mut draft, "s9", container);
        draft
    };

    base.refused(&sheet(ARRAY_TYPE), S, "an array as a sheet");
    base.accepted(&sheet(MAP_TYPE), "a map as a sheet");
}

#[test]
fn a_new_sheet_has_each_nested_type_once() {
    let base = base();
    let mut draft = Draft::new(CLIENT);
    let sheet = new_sheet(&mut draft, "s9", MAP_TYPE);
    draft.key(sheet, "rows", ARRAY_TYPE);

    base.refused(&draft, S, "a second rows list");
}

#[test]
fn a_nested_batch_is_not_one_of_the_rows() {
    let mut spec = SheetSpec::new("s1", 0, 1);
    spec.rows = series("r", 199_990);
    let built = build(&[spec], &[]);
    let nested = |count: usize| {
        let mut draft = Draft::new(CLIENT);
        let batch = draft.append(&mut built.sheets[0].batches[ROWS].clone(), ARRAY_TYPE);
        let ids = series("n", count);
        draft.child(batch, any(ids.iter().map(|id| text(id)).collect()));
        draft.bytes()
    };

    assert_eq!(Room::load(&built.bytes).run(&nested(10)), Ok(()));
    assert_eq!(
        Room::load(&built.bytes).run(&nested(11)),
        Err(HandlerViolation::TableTooLarge)
    );
}

#[test]
fn a_document_past_a_limit_may_still_shrink() {
    let mut stored = Draft::new(SERVER);
    let mut order = List::root("order");
    let ids = series("g", 203);
    let first = stored.append(&mut order, any(ids.iter().map(|id| text(id)).collect()));
    let stored = stored.bytes();
    let mut fewer = Draft::new(CLIENT);
    fewer.delete(first, 1);
    let mut more = Draft::new(CLIENT);
    more.append(&mut order.clone(), one(text("g999")));

    assert_eq!(Room::load(&stored).run(&fewer.bytes()), Ok(()));
    assert_eq!(
        Room::load(&stored).run(&more.bytes()),
        Err(HandlerViolation::TableTooLarge)
    );
}

fn style(client: u64, id: &str, entries: &[(&str, AnySpec)]) -> Draft {
    let mut draft = Draft::new(client);
    draft.root_key("styles", id, one(map(entries)));
    draft
}

#[test]
fn a_value_that_holds_a_key_twice_is_refused() {
    let base = base();
    let bold = ("bold", AnySpec::Bool(true));

    let twice = style(CLIENT, "st2", &[bold.clone(), bold.clone()]);
    base.refused(&twice, S, "bold twice");
    base.accepted(&style(CLIENT, "st2", &[bold]), "bold once");
}

#[test]
fn a_name_key_holds_at_most_1024_bytes() {
    let base = base();
    let name = |sheet: &str| {
        let mut draft = Draft::new(CLIENT);
        let key = format!("{sheet}/{}", "\u{20000}".repeat(255));
        draft.root_key("names", &key, one(text("=1")));
        draft
    };

    base.accepted(&name("abc"), "1,024 bytes");
    base.refused(&name("abcd"), S, "1,025 bytes");
}

#[test]
fn an_apply_that_was_never_validated_poisons_the_room() {
    let mut room = base().room();
    let first = style(CLIENT, "st2", &[]).bytes();
    assert_eq!(room.check(&first), Ok(()));
    let update = Update::decode_v1(&first).unwrap();
    room.doc.transact_mut().apply_update(update).unwrap();

    let second = style(CLIENT + 1, "st3", &[]).bytes();
    assert_eq!(room.check(&second), Err(S));
    assert_eq!(room.check(&second), Err(S));
}

#[test]
fn a_change_that_fails_validation_poisons_the_room() {
    let base = base();
    let blocks = block_count(&loaded(&base.bytes));
    let handler = SheetsHandler::with_block_limits(blocks, 0);
    let mut room = Room::of(handler, loaded(&base.bytes));

    let past = style(CLIENT, "st2", &[]).bytes();
    assert_eq!(room.run(&past), Err(HandlerViolation::TooManyNodes));
    // Within the limit on its own: only the failed change before it can refuse it.
    let delete = {
        let mut draft = Draft::new(CLIENT + 1);
        draft.delete(base.sheet.batches[CELLS].tail.unwrap(), 1);
        draft.bytes()
    };
    assert_eq!(room.check(&delete), Err(S));
}
