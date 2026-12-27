#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance: a workbook the document accepts is calculated, whatever the engine thinks of it.
//! Written before the build; do not edit to make a test pass.

mod support;

use achilles_sheet_calc::{Value, Values, evaluate};
use achilles_sheet_codec::raw::RawCell;
use achilles_sheet_codec::{Pos, Workbook};
use support::{put, raw_book, raw_sheet};

fn value(values: &Values, sheet: usize, row: u32, col: u32) -> &Value {
    let cells = &values.sheets.get(sheet).unwrap().cells;
    &cells
        .get(&Pos::new(row, col))
        .unwrap_or_else(|| panic!("{row}:{col} holds no value"))
        .value
}

#[test]
fn a_workbook_without_sheets_has_no_values() {
    let values = evaluate(&Workbook::default()).unwrap();
    assert!(values.sheets.is_empty());
}

#[test]
fn a_formula_the_engine_cannot_read_shows_an_error_in_its_cell_only() {
    let broken = [
        "=",
        "= ",
        "=(",
        "=1+",
        "=SUM(",
        "=SUM()",
        "={1,2;3}",
        "=\"abc",
        "=$",
        "='",
        "=[1]",
        "=A1()",
        "=not a formula !!",
    ];
    let mut sheet = raw_sheet(
        "Sheet1",
        "r1 r2",
        "c1 c2 c3 c4 c5 c6 c7 c8 c9 c10 c11 c12 c13",
    );
    for (index, formula) in broken.iter().enumerate() {
        put(&mut sheet, &format!("r1:c{}", index + 1), formula);
    }
    put(&mut sheet, "r2:c1", "=1+1");
    let values = evaluate(&raw_book(vec![sheet]).assemble()).unwrap();
    for (col, formula) in (1..).zip(broken) {
        let got = value(&values, 0, 1, col);
        assert!(matches!(got, Value::Error { .. }), "{formula}: {got:?}");
    }
    assert_eq!(*value(&values, 0, 2, 1), Value::Number(2.0));
}

#[test]
fn names_the_engine_refuses_do_not_stop_the_calculation() {
    let mut sheet = raw_sheet("Sheet1", "r1 r2", "c1 c2 c3");
    put(&mut sheet, "r1:c1", "=1+1");
    put(&mut sheet, "r1:c2", "=tax+A1B");
    let mut book = raw_book(vec![sheet]);
    // Each is a name the document takes.
    for name in [
        "A1", "R", "c", "TRUE", "Été", "TAX2026", "tax", "TAX", "s1/tax",
    ] {
        book.names
            .insert(name.to_owned(), "=`s1!$r1,$c1`".to_owned());
    }
    for (name, formula) in [
        ("empty", "="),
        ("broken", "=SUM("),
        ("constant", "=0.1"),
        ("gone", "=`s1!zz,c1`"),
        ("own", "=`r1,c1`"),
        ("itself", "=itself"),
    ] {
        book.names.insert(name.to_owned(), formula.to_owned());
    }
    let values = evaluate(&book.assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), Value::Number(2.0));
    // `A1B` is no name of the workbook.
    let unknown = Value::Error {
        error: "#NAME?".to_owned(),
    };
    assert_eq!(*value(&values, 0, 1, 2), unknown);
}

#[test]
fn settings_the_engine_does_not_know_do_not_stop_the_calculation() {
    let mut sheet = raw_sheet("Sheet1", "r1", "c1");
    put(&mut sheet, "r1:c1", "=1+1");
    let mut book = raw_book(vec![sheet]);
    book.locale = Some("xx-YY".to_owned());
    book.time_zone = Some("Nowhere/Here".to_owned());
    let values = evaluate(&book.assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), Value::Number(2.0));
}

#[test]
fn cells_outside_a_cycle_are_calculated() {
    let mut sheet = raw_sheet("Sheet1", "r1 r2", "c1 c2 c3");
    put(&mut sheet, "r1:c1", "=`r1,c2`");
    put(&mut sheet, "r1:c2", "=`r1,c1`+1");
    put(&mut sheet, "r1:c3", "=2+3");
    put(&mut sheet, "r2:c1", "=`r1,c3`*2");
    let values = evaluate(&raw_book(vec![sheet]).assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 3), Value::Number(5.0));
    assert_eq!(*value(&values, 0, 2, 1), Value::Number(10.0));
}

fn shown(locale: &str, numbers: &[f64]) -> Vec<String> {
    let mut sheet = raw_sheet("Sheet1", "r1", "c1 c2 c3 c4 c5 c6 c7 c8");
    for (col, number) in (1..).zip(numbers) {
        sheet
            .cells
            .push((format!("r1:c{col}"), RawCell::Number(*number)));
    }
    let mut book = raw_book(vec![sheet]);
    book.locale = Some(locale.to_owned());
    let values = evaluate(&book.assemble()).unwrap();
    let texts = values.sheets[0].cells.values();
    texts.map(|cell| cell.text.clone()).collect()
}

#[test]
fn a_general_number_takes_a_decimal_comma_in_id_id_alone() {
    for locale in ["en-US", "en-GB", "de-DE", "fr", "es", "id", "xx"] {
        assert_eq!(shown(locale, &[0.5]), ["0.5"], "{locale}");
    }
    assert_eq!(shown("id-ID", &[0.5]), ["0,5"]);
}

/// A half goes away from zero; what only looks like one, such as 1.00000000135, goes down.
#[test]
fn a_general_number_is_rounded_to_11_digits_as_the_web_rounds_it() {
    let numbers = [
        1_234_567_890.25,
        1_234_567_890.75,
        -2.000_000_000_05,
        1.000_000_001_35,
        0.000_000_123_456_789_012,
        -0.0,
        5e-324,
        100_000_000_000_000.5,
    ];
    let want = [
        "1234567890.3",
        "1234567890.8",
        "-2.0000000001",
        "1.0000000013",
        "1.2345678901E-7",
        "0",
        "5E-324",
        "100000000000001",
    ];
    assert_eq!(shown("en", &numbers), want);
}
