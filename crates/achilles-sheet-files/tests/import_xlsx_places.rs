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
use support::package::Package;
use support::{cell, number};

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
