#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Where a file may put its rows, cells and shared formulas.

mod support;

use achilles_office::OfficeError;
use achilles_sheet_calc::Value;
use support::package::{Package, relation, relationships, spreadsheet_type};
use support::{cell, number, text};

fn refused(body: &str) -> Option<OfficeError> {
    Package::new(&[("Sheet1", body)]).import().err()
}

#[test]
fn a_row_stands_in_the_data_of_the_sheet() {
    for body in [
        r#"<sheetData><row r="1"><row r="2"><c r="A2"><v>1</v></c></row></row></sheetData>"#,
        r#"<sheetViews><row r="1"/></sheetViews><sheetData/>"#,
        r#"<sheetData><x><row r="1"/></x></sheetData>"#,
    ] {
        assert_eq!(refused(body), Some(OfficeError::Invalid), "{body}");
    }
}

#[test]
fn a_second_data_of_a_sheet_is_read_and_gives_no_row_twice() {
    let first = r#"<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>"#;
    let next = r#"<sheetData><row r="2"><c r="A2"><v>2</v></c></row></sheetData>"#;
    let both = format!("{first}{next}");
    let out = Package::new(&[("Sheet1", &both)]).import().unwrap();
    assert_eq!(cell(out.first(), "A2"), Some(&number(2.0)));
    let twice = format!("{first}{first}");
    assert_eq!(refused(&twice), Some(OfficeError::Invalid));
}

#[test]
fn a_formula_inside_a_formula_or_a_text_fills_nothing() {
    for body in [
        concat!(
            r#"<sheetData><row r="1"><c r="A1">"#,
            r#"<f>1<f t="array" ref="A1:A3">1</f></f></c></row></sheetData>"#,
        ),
        concat!(
            r#"<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t>"#,
            r#"<c r="A2"><f t="array" ref="A2:A3">1</f></c></is></c></row></sheetData>"#,
        ),
    ] {
        let out = Package::new(&[("Sheet1", body)]).import().unwrap();
        assert_eq!(cell(out.first(), "A2"), None, "{body}");
        assert_eq!(cell(out.first(), "A3"), None, "{body}");
    }
}

#[test]
fn the_formula_texts_of_a_file_have_a_limit() {
    // Letters that do not repeat, so that the test meets this limit and not another one.
    let mut seed = 1_u32;
    let mut letter = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        char::from(b'a' + u8::try_from(seed % 26).unwrap())
    };
    let rows: String = (1..=2_200)
        .map(|row| {
            let text: String = (0..8_000).map(|_| letter()).collect();
            format!(r#"<row r="{row}"><c r="A{row}"><f>BDP("{text}")</f></c></row>"#)
        })
        .collect();
    let body = format!("<sheetData>{rows}</sheetData>");
    assert_eq!(refused(&body), Some(OfficeError::PayloadTooLarge));
}

#[test]
fn a_number_given_to_two_shared_formulas_keeps_the_first_one() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><v>1</v></c>"#,
        r#"<c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>2</v></c></row>"#,
        r#"<row r="2"><c r="B2"><f t="shared" si="0"/><v>0</v></c></row>"#,
        r#"<row r="3"><c r="B3"><f t="shared" ref="B3:B4" si="0">7+1</f><v>8</v></c></row>"#,
        r#"<row r="4"><c r="B4"><f t="shared" si="0"/><v>9</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(out.value(0, "B1"), Value::Number(2.0));
    assert_eq!(cell(out.first(), "B3"), Some(&number(8.0)));
    assert_eq!(cell(out.first(), "B4"), Some(&number(9.0)));
    assert_eq!(out.dropped("formulas"), 2);
}

#[test]
fn a_cell_stands_in_its_row_once() {
    for cells in [
        r#"<c r="A1"/><c r="A1"/>"#,
        r#"<c r="A1"><v>1</v></c><c r="A1"><v>2</v></c>"#,
        r#"<c r="B1"><v>1</v></c><c r="A1"><v>2</v></c><c><v>3</v></c>"#,
    ] {
        let body = format!(r#"<sheetData><row r="1">{cells}</row></sheetData>"#);
        assert_eq!(refused(&body), Some(OfficeError::Invalid), "{cells}");
    }
    let body = concat!(
        r#"<sheetData><row r="1"><c r="C1"><v>3</v></c><c r="A1"><v>1</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>1</v></c><c r="C2"><v>3</v></c></row></sheetData>"#,
    );
    assert_eq!(refused(body), None);
}

#[test]
fn a_cell_that_loses_its_formula_keeps_its_shared_string() {
    let rows = r#"<row r="1"><c r="A1" t="s"><f>BDP(1)</f><v>0</v></c></row>"#;
    let out = Package::rows(rows)
        .strings(&["<t>kept</t>"])
        .import()
        .unwrap();
    assert_eq!(cell(out.first(), "A1"), Some(&text("kept")));
    assert_eq!(out.dropped("formulas"), 1);
}

#[test]
fn a_shared_formula_may_start_after_a_cell_that_uses_it() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" si="0"/><v>2</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>2</v></c>"#,
        r#"<c r="B2"><f t="shared" ref="B1:B2" si="0">A2*2</f><v>4</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(out.value(0, "B1"), Value::Number(2.0));
    assert_eq!(out.value(0, "B2"), Value::Number(4.0));
    assert_eq!(out.dropped("formulas"), 0);
}

#[test]
fn the_marks_of_the_operators_give_the_values_of_the_file() {
    let rows = concat!(
        r#"<row r="1"><c r="A1" cm="1"><f t="array" ref="A1:A3">_xlfn.SEQUENCE(3)</f><v>1</v></c>"#,
        r#"<c r="C1"><f>SUM(_xlfn.ANCHORARRAY(A1))</f><v>6</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>2</v></c><c r="B2"><f>_xlfn.SINGLE(A1:A3)</f><v>2</v></c></row>"#,
        r#"<row r="3"><c r="A3"><v>3</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(out.value(0, "B2"), Value::Number(2.0));
    assert_eq!(out.value(0, "C1"), Value::Number(6.0));
}

#[test]
fn a_table_holds_no_more_columns_than_a_sheet() {
    let columns = r#"<tableColumn id="1" name="a"/>"#.repeat(16_385);
    let table = format!(
        concat!(
            r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" "#,
            r#"name="Table1" displayName="Table1" ref="A1:A2"><tableColumns>{}</tableColumns></table>"#,
        ),
        columns
    );
    let result = Package::rows("")
        .typed("xl/tables/table1.xml", &spreadsheet_type("table"))
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relation("rId1", "table", "../tables/table1.xml")),
        )
        .set("xl/tables/table1.xml", table)
        .import();
    assert_eq!(result.err(), Some(OfficeError::PayloadTooLarge));
}
