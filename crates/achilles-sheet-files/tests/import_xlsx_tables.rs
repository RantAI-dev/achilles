#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What a formula that names a table says after the import.

mod support;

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
