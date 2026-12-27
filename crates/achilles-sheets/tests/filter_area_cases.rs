#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Where a stored filter stands (rule R10), by the cases the web model reads too.

use std::collections::BTreeMap;

use achilles_sheet_codec::filter::{Condition, List, StoredFilter};
use achilles_sheet_codec::raw::{RawSheet, RawWorkbook};
use serde_json::{Value, json};

const CASES: &str =
    include_str!("../../../apps/web/src/lib/__tests__/fixtures/sheet-filter-area-cases.json");

fn text(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}

fn stored(filter: &Value) -> StoredFilter {
    let condition = || Condition {
        list: Some(List::Hide(vec!["x".to_owned()])),
        test: None,
    };
    StoredFilter {
        top: text(&filter["top"]),
        left: text(&filter["left"]),
        right: text(&filter["right"]),
        bottom: filter.get("bottom").map(text),
        cols: filter["cols"]
            .as_object()
            .unwrap()
            .keys()
            .map(|col| (col.clone(), condition()))
            .collect::<BTreeMap<_, _>>(),
    }
}

/// The area and the columns with a condition, as the cases write them.
fn resolved(case: &Value, rows: u64, cols: u64) -> Value {
    let series = |prefix: &str, count: u64| (1..=count).map(|i| format!("{prefix}{i}")).collect();
    let ids = |value: &Value| value.as_array().unwrap().iter().map(text).collect();
    let sheet = RawSheet {
        rows: series("r", rows),
        cols: series("c", cols),
        deleted_rows: ids(&case["deletedRows"]),
        deleted_cols: ids(&case["deletedCols"]),
        filter: Some(stored(&case["filter"])),
        ..RawSheet::default()
    };
    let book = RawWorkbook {
        order: vec!["s".to_owned()],
        sheets: [("s".to_owned(), sheet)].into(),
        ..RawWorkbook::default()
    };
    book.assemble().sheets[0]
        .filter
        .as_ref()
        .map_or(Value::Null, |filter| {
            let area = &filter.area;
            json!({
                "area": [area.top, area.left, area.bottom, area.right],
                "cols": filter.cols.keys().collect::<Vec<_>>(),
            })
        })
}

#[test]
fn every_case_resolves_as_the_web_model_reads_it() {
    let file: Value = serde_json::from_str(CASES).unwrap();
    let (rows, cols) = (
        file["rows"].as_u64().unwrap(),
        file["cols"].as_u64().unwrap(),
    );
    for case in file["cases"].as_array().unwrap() {
        assert_eq!(
            resolved(case, rows, cols),
            case["expected"],
            "{}",
            case["name"]
        );
    }
}
