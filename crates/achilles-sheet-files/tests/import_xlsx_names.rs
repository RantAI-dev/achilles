#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A formula stays one only where each name in it gives the value it gives in the file.

mod support;

use achilles_sheet_calc::Value;
use achilles_sheet_codec::CellContent;
use support::package::{Package, WORKBOOK};
use support::{Imported, cell, number};

const NAMES: &str = concat!(
    r#"<definedName name="TaxRate">0.21</definedName>"#,
    r#"<definedName name="Both">Sheet1!$A$1,Sheet1!$A$2</definedName>"#,
    r#"<definedName name="There" localSheetId="1">Other!$A$1</definedName>"#,
    r#"<definedName name="One">Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Mine">Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Mine" localSheetId="0">Sheet1!$A$2</definedName>"#,
    r#"<definedName name="Lost">Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Lost" localSheetId="0">Sheet1!$A$2,Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Left">Sheet1!A1</definedName>"#,
    r#"<definedName name="Column">Sheet1!$A:$A</definedName>"#,
);

/// `A1` is 100 and `A2` is 7; `B3` is the formula with the value the file has for it.
fn import(formula: &str, value: f64) -> Imported {
    let rows = format!(
        concat!(
            r#"<sheetData><row r="1"><c r="A1"><v>100</v></c></row>"#,
            r#"<row r="2"><c r="A2"><v>7</v></c></row>"#,
            r#"<row r="3"><c r="B3"><f>{}</f><v>{}</v></c></row></sheetData>"#,
        ),
        formula, value
    );
    let names = format!("</sheets><definedNames>{NAMES}</definedNames>");
    Package::new(&[("Sheet1", &rows), ("Other", "<sheetData/>")])
        .replace(WORKBOOK, "</sheets>", &names)
        .import()
        .unwrap()
}

#[test]
fn a_formula_with_a_name_that_gives_nothing_keeps_the_value_of_the_file() {
    for (formula, value) in [
        ("SUM(Sheet1:Other!A1)", 100.0),
        ("SUM(Both)", 107.0),
        ("SUM(_xleta.SUM)", 5.0),
        ("A1*TaxRate", 21.0),
        ("There+1", 1.0),
        ("Lost+1", 108.0),
        ("Left+1", 101.0),
    ] {
        let out = import(formula, value);
        assert_eq!(cell(out.first(), "B3"), Some(&number(value)), "{formula}");
        assert_eq!(out.dropped("formulas"), 1, "{formula}");
    }
}

#[test]
fn a_formula_with_a_name_of_fixed_cells_stays() {
    for (formula, value) in [("One+1", 101.0), ("Mine+1", 8.0), ("SUM(Column)", 107.0)] {
        let out = import(formula, value);
        let stored = cell(out.first(), "B3");
        assert!(
            matches!(stored, Some(CellContent::Formula { .. })),
            "{formula}: {stored:?}"
        );
        assert_eq!(out.value(0, "B3"), Value::Number(value), "{formula}");
        assert_eq!(out.dropped("formulas"), 0, "{formula}");
    }
}

#[test]
fn a_name_keeps_its_text_whether_or_not_it_gives_a_value() {
    let out = import("1", 1.0);
    let names = &out.workbook.names;
    for kept in ["TaxRate", "Left", "One"] {
        assert!(names.iter().any(|one| one.name == kept), "{kept}");
    }
}
