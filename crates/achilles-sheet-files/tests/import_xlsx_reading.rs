#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What the reader and the importer must read the same way.

mod support;

use achilles_office::OfficeError;
use support::package::{Package, RELS, ROOT_RELS, WORKBOOK, WORKBOOK_RELS};
use support::{cell, number};

const STRICT: &str = "http://purl.oclc.org/ooxml/officeDocument/relationships";

fn two_tabs() -> Package {
    let sheet = |value: u32| {
        format!(r#"<sheetData><row r="1"><c r="A1"><v>{value}</v></c></row></sheetData>"#)
    };
    Package::new(&[("One", &sheet(1)), ("Two", &sheet(2))])
}

#[test]
fn a_strict_workbook_is_read() {
    let out = two_tabs()
        .replace(
            WORKBOOK,
            "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
            "http://purl.oclc.org/ooxml/spreadsheetml/main",
        )
        .replace(WORKBOOK, RELS, STRICT)
        .replace(WORKBOOK_RELS, RELS, STRICT)
        .replace(ROOT_RELS, RELS, STRICT)
        .import()
        .unwrap();
    assert_eq!(cell(out.sheet("Two"), "A1"), Some(&number(2.0)));
}

#[test]
fn a_tab_is_read_by_the_id_of_its_relationship() {
    let out = two_tabs()
        .replace(
            WORKBOOK,
            r#"r:id="rId1""#,
            r#"xmlns:x="urn:other" x:id="rId2" r:id="rId1""#,
        )
        .import()
        .unwrap();
    assert_eq!(cell(out.sheet("One"), "A1"), Some(&number(1.0)));
    assert_eq!(cell(out.sheet("Two"), "A1"), Some(&number(2.0)));
}

#[test]
fn two_tabs_that_name_one_relationship_are_refused() {
    let second = format!(r#"xmlns:s="{STRICT}" s:id="rId&#49;""#);
    let both = format!(r#"r:id="rId2" xmlns:s="{STRICT}" s:id="rId2""#);
    for to in [r#"r:id="rId&#49;""#, &second, &both] {
        let out = two_tabs().replace(WORKBOOK, r#"r:id="rId2""#, to).import();
        assert_eq!(out.err(), Some(OfficeError::Invalid), "{to}");
    }
}

#[test]
fn a_row_without_a_number_takes_that_of_its_own_cell() {
    let rows = r#"<row><x><c/></x><c r="A5"><v>1</v></c></row>"#;
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(cell(out.first(), "A5"), Some(&number(1.0)));
}
