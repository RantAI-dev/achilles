#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The `filter` key of a sheet Map: setting, replacing and deleting it, what a refused value
//! answers, and what a server that does not know a key does with a stored one.

mod support;

use achilles_crdt::{CompactionExtractor, HandlerViolation};
use achilles_sheets::{SheetsHandler, loads, project};
use serde_json::{Value, json};
use support::encoder::deep_any_bytes;
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Any, Map, MapRef, Out, ReadTxn, Transact, TransactionMut, Update};

const TOO_LONG: HandlerViolation = HandlerViolation::TextTooLong;

/// What a client with its own id sends after `change` on the sheet `s1` of the room's document.
fn edit(room: &Room, change: impl FnOnce(&MapRef, &mut TransactionMut<'_>)) -> Vec<u8> {
    let client = loaded(&room.snapshot());
    let sheets = client.get_or_insert_map("sheets");
    let before = client.transact().state_vector();
    let mut txn = client.transact_mut();
    let Some(Out::YMap(sheet)) = sheets.get(&txn, "s1") else {
        panic!("the sheet");
    };
    change(&sheet, &mut txn);
    txn.encode_state_as_update_v1(&before)
}

fn write(room: &mut Room, filter: &Value) -> Result<(), HandlerViolation> {
    let filter = Any::from_json(&filter.to_string()).unwrap();
    let update = edit(room, |sheet, txn| {
        sheet.insert(txn, "filter", filter);
    });
    room.run(&update)
}

/// The `filter` of the first sheet as the neutral workbook writes it.
fn filter_of(room: &Room) -> Option<Value> {
    let sheet = serde_json::to_value(&room.project().sheets[0]).unwrap();
    sheet.get("filter").cloned()
}

#[test]
fn a_filter_is_set_replaced_and_deleted() {
    let base = base();
    let mut room = base.room();
    assert_eq!(filter_of(&room), None);

    let first = json!({"top": "r1", "left": "c1", "right": "c3", "cols": {}});
    assert_eq!(write(&mut room, &first), Ok(()));
    assert_eq!(
        filter_of(&room),
        Some(json!({"area": {"top": 1, "left": 1, "bottom": 5, "right": 3}, "cols": {}}))
    );

    let second = json!({"top": "r2", "left": "c2", "right": "c3", "bottom": "r4", "cols": {
        "c2": {"hide": ["a", ""]},
        "c3": {"show": ["1"], "if": {"is": "between", "value": 2, "to": 1}},
        "c1": {"if": {"is": "empty"}},
    }});
    assert_eq!(write(&mut room, &second), Ok(()));
    assert_eq!(
        filter_of(&room),
        Some(
            json!({"area": {"top": 2, "left": 2, "bottom": 4, "right": 3}, "cols": {
                "2": {"hide": ["a", ""]},
                "3": {"show": ["1"], "if": {"is": "between", "value": 2.0, "to": 1.0}},
            }})
        )
    );
    assert!(loads(&loaded(&room.snapshot())));

    let gone = edit(&room, |sheet, txn| {
        sheet.remove(txn, "filter");
    });
    assert_eq!(room.run(&gone), Ok(()));
    assert_eq!(filter_of(&room), None);
    assert!(loads(&loaded(&room.snapshot())));
    assert_eq!(room.run(&base.probe()), Ok(()));
}

#[test]
fn every_test_of_a_condition_reads_back_as_it_was_written() {
    let tests = [
        json!({"is": "empty"}),
        json!({"is": "notEmpty"}),
        json!({"is": "contains", "value": "a"}),
        json!({"is": "notContains", "value": "a"}),
        json!({"is": "startsWith", "value": "a"}),
        json!({"is": "endsWith", "value": "a"}),
        json!({"is": "textIs", "value": "A"}),
        json!({"is": "eq", "value": 1.5}),
        json!({"is": "ne", "value": 1.5}),
        json!({"is": "gt", "value": 1.5}),
        json!({"is": "ge", "value": 1.5}),
        json!({"is": "lt", "value": 1.5}),
        json!({"is": "le", "value": 1.5}),
        json!({"is": "between", "value": 1.5, "to": -1.5}),
        json!({"is": "notBetween", "value": 1.5, "to": -1.5}),
        json!({"is": "dateIs", "value": 45658}),
        json!({"is": "dateBefore", "value": 0}),
        json!({"is": "dateAfter", "value": 2_958_465}),
    ];
    let mut room = base().room();
    for test in tests {
        let filter = json!({"top": "r1", "left": "c1", "right": "c1",
            "cols": {"c1": {"if": test}}});
        assert_eq!(write(&mut room, &filter), Ok(()), "{test}");
        assert_eq!(filter_of(&room).unwrap()["cols"]["1"]["if"], test);
    }
}

#[test]
fn a_new_sheet_may_be_made_with_a_filter() {
    let base = base();
    let mut draft = Draft::new(CLIENT);
    let sheet = add_sheet(&mut draft, &SheetSpec::new("s2", 3, 2));
    let filter = filter(vec![]);
    draft.key(sheet.map, "filter", one(filter));
    draft.append(&mut base.order.clone(), one(text("s2")));
    base.accepted(&draft, "a new sheet with a filter");
}

// ---- Refusals

/// A filter over `c1` to `c3` with these conditions.
fn filter(cols: Vec<(String, AnySpec)>) -> AnySpec {
    map(&[
        ("top", text("r1")),
        ("left", text("c1")),
        ("right", text("c3")),
        ("cols", AnySpec::Map(cols)),
    ])
}

fn column(id: &str, condition: &[(&str, AnySpec)]) -> (String, AnySpec) {
    (id.to_owned(), map(condition))
}

fn set(base: &Base, content: ContentSpec) -> Draft {
    let mut draft = Draft::new(CLIENT);
    draft.key(base.sheet.map, "filter", content);
    draft
}

/// The room takes `value` or answers `expected`, and a stored document reads it the same way.
#[track_caller]
fn judged(value: AnySpec, expected: Result<(), HandlerViolation>, case: &str) {
    let base = base();
    let draft = set(&base, one(value));
    match expected {
        Ok(()) => base.accepted(&draft, case),
        Err(violation) => base.refused(&draft, violation, case),
    }
    let doc = loaded(&base.bytes);
    let update = Update::decode_v1(&draft.bytes()).unwrap();
    doc.transact_mut().apply_update(update).unwrap();
    assert_eq!(project(&doc).is_ok(), expected.is_ok(), "{case}: stored");
}

fn texts(count: usize) -> AnySpec {
    AnySpec::Array((0..count).map(|n| text(&n.to_string())).collect())
}

#[test]
fn a_filter_is_a_value_and_not_a_shared_type() {
    let base = base();
    for (case, content) in [("a map", MAP_TYPE), ("a list", ARRAY_TYPE)] {
        base.refused(&set(&base, content), S, case);
    }
}

#[test]
fn at_most_256_columns_have_a_condition() {
    let cols = |count: usize| {
        filter(
            (0..count)
                .map(|n| column(&format!("k{n}"), &[("hide", texts(0))]))
                .collect(),
        )
    };
    judged(cols(256), Ok(()), "256 columns");
    judged(cols(257), Err(S), "257 columns");
}

#[test]
fn the_lists_and_the_if_texts_share_the_limit_of_5000_texts() {
    let listed = |count| column("c1", &[("hide", texts(count))]);
    let test = column(
        "c2",
        &[("if", map(&[("is", text("textIs")), ("value", text("x"))]))],
    );
    judged(filter(vec![listed(5_000)]), Ok(()), "5,000 listed");
    judged(filter(vec![listed(5_001)]), Err(S), "5,001 listed");
    let second = column("c2", &[("show", texts(2_501))]);
    judged(filter(vec![listed(2_500), second]), Err(S), "two lists");
    judged(filter(vec![listed(4_999), test.clone()]), Ok(()), "with if");
    judged(filter(vec![listed(5_000), test.clone()]), Err(S), "if past");
    judged(filter(vec![test, listed(5_000)]), Err(S), "if first");
}

#[test]
fn the_texts_together_are_at_most_131072_units() {
    // 514 texts of 255 units and one more make the whole.
    let full: Vec<AnySpec> = (0..514).map(|n| text(&format!("{n:0>255}"))).collect();
    let with = |last: &str| {
        let mut all = full.clone();
        all.push(text(last));
        filter(vec![column("c1", &[("hide", AnySpec::Array(all))])])
    };
    judged(with("ab"), Ok(()), "131,072 units");
    judged(with("abc"), Err(S), "one unit more");
    // A pair is two units.
    judged(with("\u{1F600}"), Ok(()), "a pair to the limit");
    judged(with("\u{1F600}a"), Err(S), "a pair past it");
    let if_past = column(
        "c2",
        &[(
            "if",
            map(&[("is", text("contains")), ("value", text("abc"))]),
        )],
    );
    let listed = column("c1", &[("hide", AnySpec::Array(full.clone()))]);
    judged(filter(vec![listed, if_past]), Err(S), "the if past it");
}

#[test]
fn a_text_of_more_than_255_units_is_too_long() {
    let long = "a".repeat(256);
    let hide = column("c1", &[("hide", AnySpec::Array(vec![text(&long)]))]);
    judged(filter(vec![hide]), Err(TOO_LONG), "a listed text");
    // In the other order of keys than a map that is sorted.
    let test = map(&[("value", text(&long)), ("is", text("endsWith"))]);
    let test = column("c1", &[("if", test)]);
    judged(filter(vec![test]), Err(TOO_LONG), "an operand before is");
}

#[test]
fn the_keys_of_if_come_in_any_order() {
    let test = map(&[
        ("to", int(2)),
        ("value", int(1)),
        ("is", text("notBetween")),
    ]);
    judged(
        filter(vec![column("c1", &[("if", test)])]),
        Ok(()),
        "is last",
    );
}

/// Only an update can say a key twice: a loaded document holds it once.
#[test]
fn a_key_twice_is_refused() {
    let base = base();
    let refused = |value, case: &str| base.refused(&set(&base, one(value)), S, case);
    let hide = [("hide", texts(1))];
    let twice = |value: AnySpec, key: &str| {
        let AnySpec::Map(mut entries) = value else {
            panic!("a map");
        };
        let again = entries
            .iter()
            .find(|(name, _)| name == key)
            .unwrap()
            .clone();
        entries.push(again);
        AnySpec::Map(entries)
    };
    let plain = || filter(vec![column("c1", &hide)]);
    base.accepted(&set(&base, one(plain())), "once");
    for key in ["top", "left", "right", "cols"] {
        refused(twice(plain(), key), key);
    }
    let columns = vec![column("c1", &hide), column("c1", &hide)];
    refused(filter(columns), "a column");
    let both = [("hide", texts(1)), ("hide", texts(1))];
    refused(filter(vec![column("c1", &both)]), "hide");
    let test = map(&[("is", text("empty")), ("is", text("empty"))]);
    refused(filter(vec![column("c1", &[("if", test)])]), "is");
}

#[test]
fn a_number_is_finite_and_not_a_bigint() {
    let cases = [
        ("NaN", float(f64::NAN)),
        ("infinity", float(f64::INFINITY)),
        ("negative infinity", float(f64::NEG_INFINITY)),
        ("a buffer", AnySpec::Buffer(vec![1])),
        ("undefined", AnySpec::Undefined),
    ];
    let test = |is: &str, value: AnySpec, to: Option<AnySpec>| {
        let mut entries = vec![("is", text(is)), ("value", value)];
        entries.extend(to.map(|to| ("to", to)));
        filter(vec![column("c1", &[("if", map(&entries))])])
    };
    for (name, number) in cases {
        for is in ["eq", "dateIs"] {
            judged(test(is, number.clone(), None), Err(S), name);
        }
        let value = test("between", number.clone(), Some(int(1)));
        judged(value, Err(S), name);
        let to = test("between", int(1), Some(number));
        judged(to, Err(S), name);
    }
    judged(test("eq", AnySpec::Float32(1.5), None), Ok(()), "a float32");
    // A loaded document holds it as a plain whole number, as under every key.
    let base = base();
    let bigint = test("eq", AnySpec::BigInt(1), None);
    base.refused(&set(&base, one(bigint)), S, "a BigInt");
}

#[test]
fn hostile_values_are_refused() {
    let base = base();
    let raw = |bytes: Vec<u8>| ContentSpec::AnyRaw { count: 1, bytes };
    // A header that claims far more than the bytes hold: a list (117) and a map (118).
    let huge = |tag: u8| vec![tag, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f];
    let inside_hide = |value: Vec<u8>| {
        // {"cols": {"c1": {"hide": value}}}
        let mut bytes = vec![118, 1, 4];
        bytes.extend_from_slice(b"cols");
        bytes.extend_from_slice(&[118, 1, 2]);
        bytes.extend_from_slice(b"c1");
        bytes.extend_from_slice(&[118, 1, 4]);
        bytes.extend_from_slice(b"hide");
        bytes.extend(value);
        bytes
    };
    let cases = [
        ("a huge list", huge(117)),
        ("a huge map", huge(118)),
        ("deep nesting", deep_any_bytes(100_000)),
        ("a huge list of hidden texts", inside_hide(huge(117))),
        (
            "deep nesting in a list",
            inside_hide(deep_any_bytes(100_000)),
        ),
    ];
    for (case, bytes) in cases {
        base.refused(&set(&base, raw(bytes)), S, case);
    }
}

// ---- A key this server does not know

/// The base document with `key` set on its sheet, and the key deleted again when `deleted`.
fn stored(base: &Base, key: &str, deleted: bool) -> Vec<u8> {
    let doc = loaded(&base.bytes);
    let mut draft = Draft::new(CLIENT + 1);
    let id = draft.key(base.sheet.map, key, one(map(&[("any", int(1))])));
    if deleted {
        draft.delete(id, 1);
    }
    let update = Update::decode_v1(&draft.bytes()).unwrap();
    doc.transact_mut().apply_update(update).unwrap();
    state_of(&doc)
}

/// What a server older than a key makes of a document that holds it, or held it: it reads and is
/// searched as before, and its room takes no change.
#[test]
fn a_stored_key_the_schema_does_not_know_reads_but_takes_no_edit() {
    let base = base();
    let without = project(&loaded(&base.bytes)).unwrap();
    for deleted in [false, true] {
        let bytes = stored(&base, "banding", deleted);
        let doc = loaded(&bytes);
        assert_eq!(project(&doc), Ok(without.clone()), "deleted {deleted}");
        let found = SheetsHandler::new().extract(&doc).unwrap();
        assert_eq!(found.text, "Budget\n1\na", "deleted {deleted}");
        assert!(!loads(&doc), "deleted {deleted}");
        let edit = Room::load(&bytes).run(&base.probe());
        assert_eq!(edit, Err(S), "deleted {deleted}");
    }
}
