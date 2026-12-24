//! The shared cases, and workbooks built by the reading rules.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

use std::collections::BTreeMap;

use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{
    Area, Axis, CellContent, Name, Pos, Props, Scalar, Sheet, SheetState, Style, Workbook,
};
use serde_json::Value;

const CASES: &str =
    include_str!("../../../../apps/web/src/lib/__tests__/fixtures/sheet-calc-cases.json");

pub struct Case {
    pub name: String,
    /// What differs, when the engine cannot give Excel's values.
    pub known: Option<String>,
    pub workbook: Workbook,
    /// The expected JSON of the values.
    pub values: Value,
}

pub fn cases() -> Vec<Case> {
    let file: Value = serde_json::from_str(CASES).unwrap();
    list(&file["cases"])
        .iter()
        .map(|case| {
            let name = text(&case["name"]);
            let workbook = workbook(&case["workbook"]);
            // The loader below must lose nothing of what the case says.
            let read = serde_json::to_value(&workbook).unwrap();
            let lost = differences(&case["workbook"], &read);
            assert!(lost.is_empty(), "{name}: loaded workbook differs: {lost:?}");
            Case {
                name,
                known: case.get("known").map(text),
                workbook,
                values: case["values"].clone(),
            }
        })
        .collect()
}

/// Where `got` is not `want`. Numbers agree within one part in a billion.
pub fn differences(want: &Value, got: &Value) -> Vec<String> {
    let mut found = Vec::new();
    compare("", want, got, &mut found);
    found
}

fn compare(path: &str, want: &Value, got: &Value, found: &mut Vec<String>) {
    match (want, got) {
        (Value::Object(want), Value::Object(got)) => {
            for (key, value) in want {
                match got.get(key) {
                    Some(other) => compare(&format!("{path}/{key}"), value, other, found),
                    None => found.push(format!("{path}/{key} is missing")),
                }
            }
            for key in got.keys().filter(|key| !want.contains_key(*key)) {
                found.push(format!("{path}/{key} is not expected"));
            }
        }
        (Value::Array(want), Value::Array(got)) if want.len() == got.len() => {
            for (index, (value, other)) in want.iter().zip(got).enumerate() {
                compare(&format!("{path}/{index}"), value, other, found);
            }
        }
        (Value::Number(want), Value::Number(got)) => {
            let (a, b) = (want.as_f64().unwrap(), got.as_f64().unwrap());
            if (a - b).abs() > 1e-9 * a.abs().max(1.0) {
                found.push(format!("{path}: want {a}, got {b}"));
            }
        }
        _ if want == got => {}
        _ => found.push(format!("{path}: want {want}, got {got}")),
    }
}

fn text(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

fn entries(value: &Value) -> impl Iterator<Item = (&String, &Value)> {
    value.as_object().unwrap().iter()
}

fn number(value: &Value) -> u32 {
    u32::try_from(value.as_u64().unwrap()).unwrap()
}

fn pos(key: &str) -> Pos {
    let (row, col) = key.split_once(':').unwrap();
    Pos::new(row.parse().unwrap(), col.parse().unwrap())
}

fn scalar(value: &Value) -> Scalar<'_> {
    match value {
        Value::Bool(flag) => Scalar::Bool(*flag),
        Value::Number(number) => Scalar::Number(number.as_f64().unwrap()),
        _ => Scalar::Text(value.as_str().unwrap()),
    }
}

fn workbook(json: &Value) -> Workbook {
    Workbook {
        sheets: list(&json["sheets"]).iter().map(sheet).collect(),
        styles: entries(&json["styles"])
            .map(|(id, fields)| {
                let mut style = Style::default();
                for (key, value) in entries(fields) {
                    style.set(key, scalar(value)).unwrap();
                }
                (id.clone(), style)
            })
            .collect(),
        names: list(&json["names"])
            .iter()
            .map(|name| Name {
                sheet: name.get("sheet").map(text),
                name: text(&name["name"]),
                formula: text(&name["formula"]),
            })
            .collect(),
        locale: json.get("locale").map(text),
        time_zone: json.get("timeZone").map(text),
    }
}

fn sheet(json: &Value) -> Sheet {
    let axis = |ids: &Value| {
        list(ids)
            .iter()
            .map(|id| {
                let id = id.as_str().unwrap();
                Axis {
                    id: id.trim_start_matches('~').to_owned(),
                    live: !id.starts_with('~'),
                }
            })
            .collect()
    };
    let props = |map: &Value| -> BTreeMap<String, Props> {
        entries(map)
            .map(|(id, fields)| {
                let mut props = Props::default();
                for (key, value) in entries(fields) {
                    props.set(key, scalar(value)).unwrap();
                }
                (id.clone(), props)
            })
            .collect()
    };
    let cell = |value: &Value| match value {
        Value::Number(number) => CellContent::Number(number.as_f64().unwrap()),
        Value::Bool(flag) => CellContent::Bool(*flag),
        Value::String(literal) => CellContent::Text(literal.clone()),
        _ => match value.get("to") {
            Some(to) => CellContent::Array {
                formula: text(&value["f"]),
                to: pos(to.as_str().unwrap()),
            },
            None => CellContent::Formula {
                formula: text(&value["f"]),
            },
        },
    };
    Sheet {
        id: text(&json["id"]),
        name: text(&json["name"]),
        state: SheetState::parse(json["state"].as_str().unwrap()).unwrap(),
        color: json.get("color").map(text),
        frozen_rows: number(&json["frozenRows"]),
        frozen_cols: number(&json["frozenCols"]),
        rows: axis(&json["rows"]),
        cols: axis(&json["cols"]),
        row_props: props(&json["rowProps"]),
        col_props: props(&json["colProps"]),
        cells: entries(&json["cells"])
            .map(|(key, value)| (pos(key), cell(value)))
            .collect(),
        cell_styles: entries(&json["cellStyles"])
            .map(|(key, value)| (pos(key), text(value)))
            .collect(),
        merges: list(&json["merges"])
            .iter()
            .map(|area| Area {
                top: number(&area["top"]),
                left: number(&area["left"]),
                bottom: number(&area["bottom"]),
                right: number(&area["right"]),
            })
            .collect(),
        filter: None,
    }
}

/// A stored sheet of these ids. A `~id` is a deleted one.
pub fn raw_sheet(name: &str, rows: &str, cols: &str) -> RawSheet {
    let split = |ids: &str| {
        let all: Vec<String> = ids
            .split_whitespace()
            .map(|id| id.trim_start_matches('~').to_owned())
            .collect();
        let deleted: Vec<String> = ids
            .split_whitespace()
            .filter_map(|id| id.strip_prefix('~').map(str::to_owned))
            .collect();
        (all, deleted)
    };
    let ((rows, deleted_rows), (cols, deleted_cols)) = (split(rows), split(cols));
    RawSheet {
        name: Some(name.to_owned()),
        rows,
        deleted_rows,
        cols,
        deleted_cols,
        ..RawSheet::default()
    }
}

/// Puts a string as it is stored: a formula when it starts with `=`.
pub fn put(sheet: &mut RawSheet, key: &str, stored: &str) {
    sheet
        .cells
        .push((key.to_owned(), RawCell::Text(stored.to_owned())));
}

/// The sheets `s1..` in tab order.
pub fn raw_book(sheets: Vec<RawSheet>) -> RawWorkbook {
    let order: Vec<String> = (1..=sheets.len()).map(|n| format!("s{n}")).collect();
    RawWorkbook {
        sheets: order.iter().cloned().zip(sheets).collect(),
        order,
        ..RawWorkbook::default()
    }
}

/// The workbook of the formula tables.
pub fn book() -> Workbook {
    raw_book(vec![
        raw_sheet("Sheet1", "r1 r2 r3 r4 r5", "c1 c2 c3 c4"),
        raw_sheet("Q1 Data", "x1 x2 x3", "y1 y2 y3"),
        raw_sheet("O'Brien!", "p1 p2", "q1"),
        raw_sheet("Gone", "g1 ~g2 g3 g4", "h1 ~h2 h3"),
        raw_sheet("Été 😀", "e1", "f1"),
    ])
    .assemble()
}

/// The sheet index of a workbook-wide name in [`book`].
pub const NO_SHEET: usize = 5;
