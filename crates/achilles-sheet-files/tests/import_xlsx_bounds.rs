#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What the reader takes out of a workbook, or refuses, before the importer gets it.

mod support;

use std::sync::atomic::{AtomicBool, Ordering};

use achilles_office::OfficeError;
use achilles_sheet_calc::Value;
use achilles_sheet_codec::CellContent;
use support::hostile::*;
use support::package::*;
use support::*;

fn refused(package: &Package) -> Option<OfficeError> {
    package.import().err()
}

fn is_formula(out: &Imported, sheet: &str, a1: &str) -> bool {
    matches!(
        cell(out.sheet(sheet), a1),
        Some(CellContent::Formula { .. })
    )
}

#[test]
fn formulas_past_the_names_they_may_look_up_keep_their_values() {
    let out = import("xlsx", &names_looked_up_by_many_formulas()).unwrap();
    assert!(is_formula(&out, "Sheet1", "A1"));
    assert_eq!(cell(out.first(), "A60"), Some(&number(7.0)));
    let dropped = out.dropped("formulas");
    assert!((1..60).contains(&dropped), "{dropped}");
}

#[test]
fn a_sheet_name_longer_than_a_name_is_refused() {
    let named = |length: usize| Package::new(&[(&"a".repeat(length), "<sheetData/>")]);
    assert_eq!(refused(&named(255)), None);
    assert_eq!(refused(&named(256)), Some(OfficeError::PayloadTooLarge));
}

#[test]
fn a_table_name_longer_than_a_name_is_refused() {
    let table = format!(
        r#"<table name="{}" ref="A1:A2"><tableColumns><tableColumn id="1" name="a"/></tableColumns></table>"#,
        "t".repeat(256)
    );
    let package = one()
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relation("rId1", "table", "../tables/table1.xml")),
        )
        .set("xl/tables/table1.xml", table);
    assert_eq!(refused(&package), Some(OfficeError::PayloadTooLarge));
}

#[test]
fn a_sheet_whose_id_is_theme_stays() {
    let sheet = |value: &str| {
        format!(r#"<sheetData><row r="1"><c r="A1"><v>{value}</v></c></row></sheetData>"#)
    };
    let out = Package::new(&[("One", &sheet("1")), ("Two", &sheet("2"))])
        .replace(WORKBOOK, r#"r:id="rId2""#, r#"r:id="theme""#)
        .replace(WORKBOOK_RELS, r#"Id="rId2""#, r#"Id="theme""#)
        .related("rIdTh", "theme", "theme/theme1.xml")
        .set("xl/theme/theme1.xml", "<theme/>")
        .import()
        .unwrap();
    assert_eq!(cell(out.sheet("Two"), "A1"), Some(&number(2.0)));
}

#[test]
fn formulas_of_a_sheet_with_a_bang_in_its_name_keep_their_values() {
    let own = concat!(
        r#"<sheetData><row r="1"><c r="A1"><f>1+1</f><v>2</v></c>"#,
        r#"<c r="B1"><f>A1</f><v>2</v></c></row></sheetData>"#,
    );
    let other = r#"<sheetData><row r="1"><c r="A1"><f>'a!b'!A1</f><v>2</v></c></row></sheetData>"#;
    let out = Package::new(&[("a!b", own), ("Other", other)])
        .import()
        .unwrap();
    assert_eq!(cell(out.sheet("a!b"), "A1"), Some(&number(2.0)));
    assert_eq!(cell(out.sheet("a!b"), "B1"), Some(&number(2.0)));
    assert_eq!(out.dropped("formulas"), 2);
    assert!(is_formula(&out, "Other", "A1"));
}

/// The file is refused before the importer sees it.
#[test]
fn a_tab_that_leads_nowhere_is_refused() {
    static PANICKED: AtomicBool = AtomicBool::new(false);
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        PANICKED.store(true, Ordering::SeqCst);
        before(info);
    }));
    let package = one().replace(
        WORKBOOK,
        "</sheets>",
        r#"<sheet name="Gone" sheetId="9" r:id="rId9"/></sheets>"#,
    );
    assert_eq!(refused(&package), Some(OfficeError::Invalid));
    assert!(!PANICKED.load(Ordering::SeqCst));
}

#[test]
fn a_row_given_twice_or_a_cell_outside_its_row_is_refused() {
    for rows in [
        r#"<row r="5"><c r="A5"><v>1</v></c></row><row r="5"><c r="B5"><v>2</v></c></row>"#,
        r#"<row r="2"/><row r="1"/><row r="2"/>"#,
        r#"<row r="2"/><row r="1"/><row><c r="A2"><v>1</v></c></row>"#,
        r#"<row r="1"><c r="A2"><v>1</v></c></row>"#,
        r#"<row r="1"><c r="A2"/></row>"#,
    ] {
        let code = refused(&Package::rows(rows));
        assert_eq!(code, Some(OfficeError::Invalid), "{rows}");
    }
}

#[test]
fn rows_out_of_order_are_read() {
    let rows = concat!(
        r#"<row r="3"><c r="A3"><v>3</v></c></row>"#,
        r#"<row r="1"><c r="A1"><v>1</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>2</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    for (at, value) in [("A1", 1.0), ("A2", 2.0), ("A3", 3.0)] {
        assert_eq!(cell(out.first(), at), Some(&number(value)), "{at}");
    }
}

#[test]
fn an_error_the_importer_has_no_name_for_keeps_its_text() {
    let rows = r##"<row r="1"><c r="A1" t="e"><v>#FIELD!</v></c><c r="B1" t="e"><v>#DIV/0!</v></c></row>"##;
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(cell(out.first(), "A1"), Some(&text("#FIELD!")));
    let formula = "=#DIV/0!".to_owned();
    let known = CellContent::Formula { formula };
    assert_eq!(cell(out.first(), "B1"), Some(&known));
}

#[test]
fn a_formula_that_spills_is_stored_once_and_fills_again() {
    let rows = concat!(
        r#"<row r="1"><c r="A1" cm="1"><f t="array" ref="A1:A3">SEQUENCE(3)</f><v>1</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>2</v></c></row>"#,
        r#"<row r="3"><c r="A3"><v>3</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    assert!(is_formula(&out, "Sheet1", "A1"));
    assert_eq!(cell(out.first(), "A2"), None);
    assert_eq!(cell(out.first(), "A3"), None);
    assert_eq!(out.value(0, "A3"), Value::Number(3.0));
}

#[test]
fn the_chart_of_a_chart_sheet_is_counted() {
    let out = one()
        .replace(
            WORKBOOK,
            "</sheets>",
            r#"<sheet name="Chart" sheetId="5" r:id="rId5"/></sheets>"#,
        )
        .related("rId5", "chartsheet", "chartsheets/sheet1.xml")
        .set("xl/chartsheets/sheet1.xml", "<chartsheet/>")
        .set("xl/charts/chart1.xml", "<chartSpace/>")
        .typed(
            "xl/charts/chart1.xml",
            "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
        )
        .names(r#"<definedName name="Gone" localSheetId="1">Sheet1!$A$1</definedName>"#)
        .import()
        .unwrap();
    assert_eq!(out.workbook.sheets.len(), 1);
    assert_eq!(out.dropped("charts"), 1);
    assert_eq!(out.dropped("definedNames"), 1);
}
