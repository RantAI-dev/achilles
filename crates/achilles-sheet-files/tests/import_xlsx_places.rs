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
use support::package::Package;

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
