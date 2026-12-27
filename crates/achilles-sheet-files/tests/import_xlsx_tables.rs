#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What a formula that names a table says after the import.

mod support;

use achilles_sheet_calc::Value;
use achilles_sheet_codec::CellContent;
use support::package::{Package, inline, relation, relationships, spreadsheet_type};
use support::{Imported, cell, number};

/// A table `Table1` of one column, over `A1` and the rows below it down to `last`.
fn import(rows: &str, column: &str, last: u32, names: &str) -> Imported {
    let table = format!(
        concat!(
            r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" "#,
            r#"name="Table1" displayName="Table1" ref="A1:A{}"><tableColumns count="1">"#,
            r#"<tableColumn id="1" name="{}"/></tableColumns></table>"#,
        ),
        last, column
    );
    let mut package = Package::rows(rows)
        .typed("xl/tables/table1.xml", &spreadsheet_type("table"))
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relation("rId1", "table", "../tables/table1.xml")),
        )
        .set("xl/tables/table1.xml", table);
    if !names.is_empty() {
        package = package.names(names);
    }
    package.import().unwrap()
}

#[test]
fn a_name_of_a_table_column_gives_no_more_than_one_value_in_a_plain_cell() {
    let rows = format!(
        concat!(
            r#"<row r="1">{}</row>"#,
            r#"<row r="2"><c r="A2"><v>20</v></c><c r="B2"><v>2</v></c>"#,
            r#"<c r="C2"><f>B2*Prices</f><v>40</v></c></row>"#,
            r#"<row r="3"><c r="A3"><v>30</v></c></row>"#,
        ),
        inline("A1", "a")
    );
    let out = import(
        &rows,
        "a",
        3,
        r#"<definedName name="Prices">Table1[a]</definedName>"#,
    );
    assert_eq!(cell(out.first(), "C2"), Some(&number(40.0)));
    assert_eq!(cell(out.first(), "C3"), None);
    assert_eq!(out.dropped("formulas"), 1);
}

#[test]
fn a_shared_formula_with_a_table_keeps_the_value_of_each_row() {
    let formula = "Table1[[#This Row],[Unit]]*2";
    let rows = format!(
        concat!(
            r#"<row r="1">{}</row>"#,
            r#"<row r="2"><c r="A2"><v>1</v></c>"#,
            r#"<c r="D2"><f t="shared" ref="D2:D4" si="0">{}</f><v>2</v></c></row>"#,
            r#"<row r="3"><c r="A3"><v>2</v></c><c r="D3"><f t="shared" si="0"/><v>4</v></c></row>"#,
            r#"<row r="4"><c r="A4"><v>3</v></c><c r="D4"><f t="shared" si="0"/><v>6</v></c></row>"#,
        ),
        inline("A1", "Unit"),
        formula
    );
    let out = import(&rows, "Unit", 4, "");
    let first = cell(out.first(), "D2");
    assert!(
        matches!(first, Some(CellContent::Formula { .. })),
        "{first:?}"
    );
    for (at, value) in [("D2", 2.0), ("D3", 4.0), ("D4", 6.0)] {
        assert_eq!(out.value(0, at), Value::Number(value), "{at}");
    }
    assert_eq!(out.dropped("formulas"), 2);
}

#[test]
fn a_name_of_the_row_of_a_table_is_left_out_and_the_cell_keeps_its_value() {
    let rows = format!(
        concat!(
            r#"<row r="1">{}</row>"#,
            r#"<row r="5"><c r="A5"><v>50</v></c><c r="B5"><f>Cur</f><v>50</v></c></row>"#,
        ),
        inline("A1", "Amount")
    );
    let out = import(
        &rows,
        "Amount",
        5,
        r#"<definedName name="Cur">Table1[@Amount]</definedName>"#,
    );
    assert_eq!(cell(out.first(), "B5"), Some(&number(50.0)));
    assert_eq!(out.dropped("formulas"), 1);
    assert_eq!(out.dropped("definedNames"), 1);
}
