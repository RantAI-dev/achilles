#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What the cells of an imported sheet hold and look like beside their formulas.

mod support;

use achilles_sheet_calc::Value;
use achilles_sheet_codec::{Style, Workbook};
use support::package::{Package, WORKBOOK};
use support::{cell, number, pos};
use yrs::updates::decoder::Decode;
use yrs::{Map, MapRef, Out, Transact, Update};

#[test]
fn an_error_a_cell_holds_stays_an_error() {
    let rows = concat!(
        r#"<row r="1"><c r="A1" t="e"><v>#N/A</v></c><c r="B1"><f>ISERROR(A1)</f></c>"#,
        r#"<c r="C1" t="e"><f>BDP(1)</f><v>#DIV/0!</v></c><c r="D1"><f>ISERROR(C1)</f></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(out.value(0, "B1"), Value::Bool(true));
    assert_eq!(out.value(0, "D1"), Value::Bool(true));
    let held = |error: &str| Value::Error {
        error: error.to_owned(),
    };
    assert_eq!(out.value(0, "A1"), held("#N/A"));
    assert_eq!(out.value(0, "C1"), held("#DIV/0!"));
}

#[test]
fn a_length_of_time_is_no_day_of_the_calendar() {
    let rows = concat!(
        r#"<row r="1"><c r="A1" s="5"><v>0.354166666666667</v></c>"#,
        r#"<c r="B1" s="6"><v>1.5</v></c><c r="C1" s="7"><v>2</v></c></row>"#,
    );
    let formats = concat!(
        r#"<numFmts><numFmt numFmtId="164" formatCode="[h]:mm"/>"#,
        r#"<numFmt numFmtId="165" formatCode="[mm]:ss"/>"#,
        r#"<numFmt numFmtId="166" formatCode="[h]"/></numFmts><fonts>"#,
    );
    let out = Package::rows(rows)
        .replace(
            WORKBOOK,
            "<sheets>",
            r#"<workbookPr date1904="1"/><sheets>"#,
        )
        .replace("xl/styles.xml", "<fonts>", formats)
        .replace(
            "xl/styles.xml",
            "</cellXfs>",
            r#"<xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/></cellXfs>"#,
        )
        .import()
        .unwrap();
    let sheet = out.first();
    assert_eq!(cell(sheet, "A1"), Some(&number(0.354_166_666_666_667)));
    assert_eq!(cell(sheet, "B1"), Some(&number(1.5)));
    assert_eq!(cell(sheet, "C1"), Some(&number(2.0)));
}

#[test]
fn a_plain_cell_stays_plain_in_a_row_or_column_with_a_style() {
    let body = concat!(
        r#"<cols><col min="2" max="2" style="3"/></cols><sheetData>"#,
        r#"<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row>"#,
        r#"<row r="2" s="3" customFormat="1"><c r="A2"><v>3</v></c></row></sheetData>"#,
    );
    let out = Package::new(&[("Sheet1", body)]).import().unwrap();
    let sheet = out.first();
    for at in ["B1", "A2"] {
        assert!(sheet.cell_styles.contains_key(&pos(at)), "{at}");
        assert_eq!(out.style(sheet, at), Style::default(), "{at}");
    }
    assert!(!sheet.cell_styles.contains_key(&pos("A1")));
}

#[test]
fn what_stands_under_a_merged_area_stays() {
    let body = concat!(
        r#"<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c>"#,
        r#"<c r="C1"><f>B1</f><v>2</v></c></row></sheetData>"#,
        r#"<mergeCells count="2"><mergeCell ref="A1:B1"/><mergeCell ref="D4:D4"/></mergeCells>"#,
    );
    let out = Package::new(&[("Sheet1", body)]).import().unwrap();
    assert_eq!(out.first().merges.len(), 1);
    // A cell under a merge is stored and not shown: it takes the area apart to see it.
    let unmerged = unmerged(&out.update);
    assert_eq!(cell(&unmerged.sheets[0], "B1"), Some(&number(2.0)));
}

fn unmerged(update: &[u8]) -> Workbook {
    let doc = achilles_crdt::new_document();
    let update = Update::decode_v1(update).unwrap();
    doc.transact_mut().apply_update(update).unwrap();
    let sheets = doc.get_or_insert_map("sheets");
    let mut txn = doc.transact_mut();
    let merged: Vec<MapRef> = sheets
        .iter(&txn)
        .filter_map(|(_, sheet)| match sheet {
            Out::YMap(sheet) => match sheet.get(&txn, "merges") {
                Some(Out::YMap(merges)) => Some(merges),
                _ => None,
            },
            _ => None,
        })
        .collect();
    merged.iter().for_each(|merges| merges.clear(&mut txn));
    drop(txn);
    achilles_sheets::project(&doc).unwrap()
}
