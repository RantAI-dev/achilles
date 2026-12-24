#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Files made to hurt. Each must end by itself.

mod support;

use achilles_office::OfficeError;
use achilles_sheet_codec::CellContent;
use support::hostile::*;
use support::package::*;
use support::*;

fn refused(package: &Package) -> Option<OfficeError> {
    package.import().err()
}

fn read(file: &[u8]) -> Imported {
    import("xlsx", file).unwrap()
}

#[test]
fn every_hostile_file_is_read_or_refused() {
    for (number, (file, expected)) in EVERY.into_iter().enumerate() {
        assert_eq!(import("xlsx", &file()).err(), expected, "file {number}");
    }
}

#[test]
fn a_million_styled_empty_cells_are_no_content() {
    let out = read(&a_million_styled_empty_cells());
    assert_eq!(
        (out.first().rows.len(), out.first().cols.len()),
        (1_000, 26)
    );
    assert!(out.first().cells.is_empty());
}

#[test]
fn a_formula_past_the_greatest_depth_keeps_its_value() {
    let out = read(&a_formula_of_the_greatest_depth());
    assert!(matches!(
        cell(out.first(), "A1"),
        Some(CellContent::Formula { .. })
    ));
    assert_eq!(cell(out.first(), "B1"), Some(&number(2.0)));
    assert_eq!(cell(out.first(), "C1"), Some(&number(3.0)));
    assert_eq!(out.dropped("formulas"), 2);
}

#[test]
fn a_defined_name_nested_without_end_is_left_out() {
    let out = read(&a_defined_name_nested_without_end());
    assert!(out.workbook.names.is_empty());
    assert_eq!(out.dropped("definedNames"), 1);
}

#[test]
fn an_array_formula_over_the_whole_sheet() {
    // The whole sheet, and one cell more than an array may fill.
    for area in ["A1:XFD1048576", "A1:A10001"] {
        let rows =
            format!(r#"<row r="1"><c r="A1"><f t="array" ref="{area}">1</f><v>4</v></c></row>"#);
        let out = Package::rows(&rows).import().unwrap();
        assert_eq!(cell(out.first(), "A1"), Some(&number(4.0)), "{area}");
        assert_eq!(out.dropped("formulas"), 1, "{area}");
    }
}

#[test]
fn merges_of_the_whole_sheet() {
    // The whole sheet, and one whose rows and columns a document could hold.
    for area in ["A1:XFD1048576", "A1:ZZ2000"] {
        let merge = format!(r#"</sheetData><mergeCells><mergeCell ref="{area}"/></mergeCells>"#);
        let package = one().replace(SHEET, "</sheetData>", &merge);
        assert_eq!(
            refused(&package),
            Some(OfficeError::PayloadTooLarge),
            "{area}"
        );
    }
}

#[test]
fn a_cell_far_outside_a_sheet() {
    let package = Package::rows(r#"<row r="-5"><c r="A99999999999"><v>1</v></c></row>"#);
    assert_eq!(refused(&package), Some(OfficeError::Invalid));
}

#[test]
fn not_a_workbook() {
    let text = import("xlsx", b"name,score").err();
    assert_eq!(text, Some(OfficeError::UnsupportedMediaType));
    let cut = one().zip();
    assert_eq!(
        import("xlsx", &cut[..cut.len() / 2]).err(),
        Some(OfficeError::Invalid)
    );
}
