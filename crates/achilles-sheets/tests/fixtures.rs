#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance (W4-6 PR 1): the documents and edit sequences that real Yjs wrote (fixtures/gen.ts)
//! pass the room and read as the JSON beside them, the seed and its two clients, and the search text.
//! Written before the build; do not edit to make a test pass.

mod support;

use std::path::PathBuf;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{CompactionExtractor, CrdtAssetHandler, RootKind};
use achilles_sheet_codec::formula::tokens;
use achilles_sheet_codec::{Area, Resolved, Workbook};
use achilles_sheets::{SEED, SheetsHandler, project};
use base64ct::{Base64, Encoding};
use serde_json::Value;
use support::*;

struct Case {
    name: String,
    base: Option<Vec<u8>>,
    updates: Vec<Vec<u8>>,
    workbook: Value,
    refs: Vec<Value>,
}

fn bytes(value: &Value) -> Vec<u8> {
    Base64::decode_vec(value.as_str().unwrap()).unwrap()
}

fn cases() -> Vec<Case> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../apps/web/src/lib/__tests__/fixtures/sheet-doc-cases.json");
    let file = std::fs::read_to_string(&path).unwrap();
    let parsed: Value = serde_json::from_str(&file).unwrap();
    parsed["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| Case {
            name: case["name"].as_str().unwrap().to_owned(),
            base: (!case["base"].is_null()).then(|| bytes(&case["base"])),
            updates: case["updates"]
                .as_array()
                .unwrap()
                .iter()
                .map(bytes)
                .collect(),
            workbook: numbers(case["workbook"].clone()),
            refs: case["refs"].as_array().unwrap().clone(),
        })
        .collect()
}

fn case(name: &str) -> Case {
    cases()
        .into_iter()
        .find(|case| case.name == name)
        .unwrap_or_else(|| panic!("no case {name}"))
}

/// JavaScript has one number type, so `2` and `2.0` are the same value.
fn numbers(value: Value) -> Value {
    match value {
        Value::Number(number) => Value::from(number.as_f64().unwrap()),
        Value::Array(items) => Value::Array(items.into_iter().map(numbers).collect()),
        Value::Object(entries) => {
            Value::Object(entries.into_iter().map(|(k, v)| (k, numbers(v))).collect())
        }
        other => other,
    }
}

fn json(workbook: &Workbook) -> Value {
    numbers(serde_json::to_value(workbook).unwrap())
}

fn check_refs(workbook: &Workbook, refs: &[Value], case: &str) {
    for expected in refs {
        let formula = expected["formula"].as_str().unwrap();
        let token = tokens(formula).unwrap().remove(0);
        let sheet = expected["sheet"].as_u64().unwrap() as usize;
        let side = |key: &str| expected["resolved"][key].as_u64().unwrap() as u32;
        let area = Area {
            top: side("top"),
            left: side("left"),
            bottom: side("bottom"),
            right: side("right"),
        };
        assert_eq!(
            workbook.resolve(sheet, &token),
            Resolved::Area { sheet, area },
            "{case}: {formula}"
        );
    }
}

/// An edit any document takes: a new client writes a setting.
fn settings_probe() -> Vec<u8> {
    let mut draft = Draft::new(999);
    draft.root_key("settings", "locale", one(text("en-GB")));
    draft.bytes()
}

#[test]
fn every_case_passes_the_room_and_reads_as_its_json() {
    let cases = cases();
    assert!(cases.len() >= 24, "the fixture file lost cases");
    for case in &cases {
        let mut room = match &case.base {
            Some(base) => Room::load(base),
            None => Room::empty(),
        };
        for (step, update) in case.updates.iter().enumerate() {
            assert_eq!(room.run(update), Ok(()), "{} step {step}", case.name);
        }
        let workbook = room.project();
        assert_eq!(json(&workbook), case.workbook, "{}", case.name);
        check_refs(&workbook, &case.refs, &case.name);
        assert!(room.handler.extract(&room.doc).is_ok(), "{}", case.name);

        // Encoded, loaded again and with a room state built from it, the document reads the same
        // and takes the next edit.
        let mut reloaded = Room::load(&room.snapshot());
        assert_eq!(
            json(&reloaded.project()),
            case.workbook,
            "{}: reload",
            case.name
        );
        assert_eq!(
            reloaded.run(&settings_probe()),
            Ok(()),
            "{}: after reload",
            case.name
        );
    }
}

#[test]
fn an_empty_document_reads_as_the_seed() {
    let empty = project(&achilles_crdt::new_document()).unwrap();
    assert_eq!(json(&empty), json(&workbook_of(SEED)));
    assert_eq!(json(&empty), case("seed").workbook);
    assert_eq!(empty.sheets.len(), 1);
    let sheet = &empty.sheets[0];
    assert_eq!((sheet.rows.len(), sheet.cols.len()), (1_000, 26));
    assert!(
        sheet
            .rows
            .iter()
            .chain(&sheet.cols)
            .all(|axis| axis.live && axis.id.len() <= 5)
    );
    assert!(sheet.id.len() <= 5);
    assert!(sheet.cells.is_empty());
    assert_eq!(case("seed").updates, vec![SEED.to_vec()]);
}

#[test]
fn two_clients_seeding_in_any_order_keep_both_edits() {
    let case = case("two clients seeding");
    // [seed, seed, A's two updates, B's two updates]
    let [seed_a, seed_b, a1, a2, b1, b2] = case.updates.as_slice() else {
        panic!("the case holds six updates");
    };
    assert_eq!((seed_a.as_slice(), seed_b.as_slice()), (SEED, SEED));
    let a: [&[u8]; 3] = [SEED, a1, a2];
    let b: [&[u8]; 3] = [SEED, b1, b2];
    // Every interleaving of the two clients, each keeping its own order.
    for mask in 0_u32..64 {
        if mask.count_ones() != 3 {
            continue;
        }
        let (mut next_a, mut next_b) = (a.iter(), b.iter());
        let mut room = Room::empty();
        for step in 0..6 {
            let side = if mask & (1 << step) != 0 {
                next_a.next()
            } else {
                next_b.next()
            };
            assert_eq!(
                room.run(side.unwrap()),
                Ok(()),
                "order {mask:06b} step {step}"
            );
        }
        assert_eq!(json(&room.project()), case.workbook, "order {mask:06b}");
    }
}

#[test]
fn the_handler_is_the_sheet_kind_with_the_five_roots_and_references_no_blob() {
    let handler = SheetsHandler::new();
    assert_eq!(handler.kind(), AssetKind::Sheet);
    let mut roots = handler.roots().to_vec();
    roots.sort_by_key(|(name, _)| *name);
    assert_eq!(
        roots,
        vec![
            ("names", RootKind::Map),
            ("order", RootKind::Array),
            ("settings", RootKind::Map),
            ("sheets", RootKind::Map),
            ("styles", RootKind::Map),
        ]
    );
    let ids = std::collections::BTreeSet::new();
    let mut future = handler.check_blobs(uuid::Uuid::nil(), &ids);
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    assert!(matches!(
        future.as_mut().poll(&mut context),
        std::task::Poll::Ready(Ok(()))
    ));
}

#[test]
fn the_search_text_is_the_names_and_the_literal_values_in_grid_order() {
    let budget = SheetSpec::new("s1", 6, 3)
        .named("Budget")
        // Stored out of grid order.
        .cell("r2:c2", float(2.5))
        .cell("r2:c1", text("Pens"))
        .cell("r1:c2", text("Cost"))
        .cell("r1:c1", text("Item"))
        .cell("r3:c1", text("=1+1"))
        .cell("r3:c2", AnySpec::Bool(true))
        .cell("r3:c3", array("=2", "r3:c3"))
        .cell("r4:c1", text("'=literal"))
        .cell("r5:c1", text("deleted row"))
        .cell("r6:c1", text("merged"))
        .cell("r6:c2", text("covered"))
        .delete_rows(&["r5"])
        .merge("r6:c1", "r6:c3");
    let notes = SheetSpec::new("s2", 2, 2)
        .named("Notes")
        .cell("r1:c1", int(7));
    let empty = SheetSpec::new("s3", 2, 2).named("Spare");
    let built = build(&[budget, notes, empty], &[]);
    let content = SheetsHandler::new().extract(&loaded(&built.bytes)).unwrap();
    let lines: Vec<&str> = content
        .text
        .lines()
        .filter(|line| !line.is_empty())
        .collect();
    assert_eq!(
        lines,
        vec![
            "Budget",
            "Item\tCost",
            "Pens\t2.5",
            "=literal",
            "merged",
            "Notes",
            "7",
            "Spare"
        ]
    );
    assert!(content.blob_ids.is_empty());
}
