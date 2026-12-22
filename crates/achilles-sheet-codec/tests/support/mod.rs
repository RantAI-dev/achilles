//! Builders of stored parts for the reading tests.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Props, Sheet, Style, Workbook};

/// `prefix1` to `prefixN`.
pub fn series(prefix: &str, count: usize) -> Vec<String> {
    (1..=count).map(|i| format!("{prefix}{i}")).collect()
}

/// A sheet of the rows `r1..` and columns `c1..`.
pub fn grid(rows: usize, cols: usize) -> RawSheet {
    RawSheet {
        rows: series("r", rows),
        cols: series("c", cols),
        ..RawSheet::default()
    }
}

pub fn int(sheet: &mut RawSheet, key: &str, value: i32) {
    sheet
        .cells
        .push((key.to_owned(), RawCell::Number(value.into())));
}

pub fn array(sheet: &mut RawSheet, key: &str, to: &str) {
    let cell = RawCell::Array {
        formula: "=1".to_owned(),
        to: to.to_owned(),
    };
    sheet.cells.push((key.to_owned(), cell));
}

pub fn merge(sheet: &mut RawSheet, first: &str, last: &str) {
    sheet.merges.insert(first.to_owned(), last.to_owned());
}

/// The sheets `s1..` in tab order, and the bold style `st1`.
pub fn book(sheets: Vec<RawSheet>) -> RawWorkbook {
    let ids = series("s", sheets.len());
    RawWorkbook {
        order: ids.clone(),
        sheets: ids.into_iter().zip(sheets).collect(),
        styles: [(
            "st1".to_owned(),
            Style {
                bold: true,
                ..Style::default()
            },
        )]
        .into(),
        ..RawWorkbook::default()
    }
}

pub fn read(sheets: Vec<RawSheet>) -> Workbook {
    book(sheets).assemble()
}

pub fn read_one(sheet: RawSheet) -> Sheet {
    read(vec![sheet]).sheets.swap_remove(0)
}

pub fn size(value: f64) -> Props {
    Props {
        size: Some(value),
        ..Props::default()
    }
}

pub fn styled(style: &str) -> Props {
    Props {
        style: Some(style.to_owned()),
        ..Props::default()
    }
}
