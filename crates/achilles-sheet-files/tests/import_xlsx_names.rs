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
use support::package::{Package, WORKBOOK, relation, relationships, spreadsheet_type};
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

#[test]
fn defined_names_stop_at_the_limit_on_looked_up_names() {
    let mut package = Package::rows("");
    let mut relations = String::new();
    for number in 0..20_u8 {
        let column = char::from(b'A' + number);
        let name = format!("T{number:02}{}", "x".repeat(250));
        let table = format!(
            concat!(
                r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" "#,
                r#"id="{}" name="{name}" displayName="{name}" ref="{column}1:{column}2">"#,
                r#"<tableColumns count="1"><tableColumn id="1" name="a"/></tableColumns></table>"#,
            ),
            u32::from(number) + 1,
            name = name,
            column = column
        );
        let part = format!("xl/tables/table{number}.xml");
        let target = format!("../tables/table{number}.xml");
        relations += &relation(&format!("rId{number}"), "table", &target);
        package = package
            .typed(&part, &spreadsheet_type("table"))
            .set(&part, table);
    }
    let text = vec!["x"; 500].join("+");
    let names: String = (0..2_000)
        .map(|n| format!(r#"<definedName name="name_{n}">{text}</definedName>"#))
        .collect();
    // Padding, so that the test meets this limit and not another one.
    let mut seed = 1_u32;
    let padding: String = (0..200_000)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            char::from(b'a' + u8::try_from(seed % 26).unwrap())
        })
        .collect();
    let out = package
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relations),
        )
        .set("docProps/pad.bin", padding)
        .names(&names)
        .import()
        .unwrap();
    let dropped = out.dropped("definedNames");
    assert!((100..200).contains(&dropped), "{dropped}");
    assert_eq!(out.workbook.names.len() as u64 + dropped, 2_000);
}
