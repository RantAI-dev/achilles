#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance: the cases the server and the browser share. Written before the build; do not edit to
//! make a test pass.

mod support;

use achilles_sheet_calc::evaluate;
use serde_json::Value;

/// The sheets and the positions that hold a value, without the values.
fn positions(values: &Value) -> Vec<(Value, Vec<String>)> {
    values["sheets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|sheet| {
            let cells = sheet["cells"].as_object().unwrap();
            (sheet["id"].clone(), cells.keys().cloned().collect())
        })
        .collect()
}

#[test]
fn every_case_calculates_to_excels_values() {
    let mut wrong = Vec::new();
    for case in support::cases() {
        let values = evaluate(&case.workbook).unwrap_or_else(|e| panic!("{}: {e}", case.name));
        let got = serde_json::to_value(&values).unwrap();
        // A known difference is not compared, but the case still calculates the same cells.
        if case.known.is_some() {
            if positions(&case.values) != positions(&got) {
                wrong.push(format!("{}: other cells hold a value: {got}", case.name));
            }
            continue;
        }
        let found = support::differences(&case.values, &got);
        wrong.extend(found.into_iter().map(|d| format!("{}: {d}", case.name)));
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn the_same_workbook_calculates_to_the_same_values() {
    for case in support::cases() {
        let first = evaluate(&case.workbook).unwrap();
        let second = evaluate(&case.workbook).unwrap();
        assert_eq!(first, second, "{}", case.name);
    }
}
