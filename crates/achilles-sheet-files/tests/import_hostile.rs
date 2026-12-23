#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Files made to hurt. Each must end by itself.

mod support;

use std::fmt::Write as _;

use achilles_office::OfficeError;
use achilles_sheet_codec::CellContent;
use support::package::*;
use support::*;

fn refused(package: &Package) -> Option<OfficeError> {
    package.import().err()
}

fn one() -> Package {
    Package::rows(r#"<row r="1"><c r="A1"><v>1</v></c></row>"#)
}

#[test]
fn too_many_entries() {
    let mut package = one();
    for n in 0..2_000 {
        package = package.set(&format!("xl/media/{n}.png"), "");
    }
    assert_eq!(refused(&package), Some(OfficeError::PayloadTooLarge));
}

#[test]
fn a_high_expansion_ratio() {
    let spaces = " ".repeat(20 << 20);
    let package = one().replace(SHEET, "<sheetData>", &format!("<sheetData>{spaces}"));
    assert_eq!(refused(&package), Some(OfficeError::PayloadTooLarge));
}

#[test]
fn nested_elements() {
    let deep = "<x>".repeat(300) + &"</x>".repeat(300);
    let package = one().replace(SHEET, "</sheetData>", &format!("</sheetData>{deep}"));
    assert_eq!(refused(&package), Some(OfficeError::Invalid));
}

#[test]
fn a_doctype_in_a_part_not_named_xml() {
    let part = r#"<!DOCTYPE a [<!ENTITY e "x">]><worksheet/>"#;
    let package = one().set("xl/worksheets/sheet1.data", part).replace(
        "xl/_rels/workbook.xml.rels",
        "sheet1.xml",
        "sheet1.data",
    );
    assert_eq!(refused(&package), Some(OfficeError::UnsafeXml));
}

#[test]
fn a_million_styled_empty_cells() {
    let mut rows = String::new();
    for row in 1..=1_000 {
        write!(rows, r#"<row r="{row}">"#).unwrap();
        for col in 0..1_000_u32 {
            let letters = [col / 676, col / 26 % 26, col % 26].map(|n| char::from(b'A' + n as u8));
            let letters: String = letters.iter().collect();
            let letters = letters.trim_start_matches('A');
            let letters = if letters.is_empty() { "A" } else { letters };
            write!(rows, r#"<c r="{letters}{row}" s="3"/>"#).unwrap();
        }
        rows.push_str("</row>");
    }
    let out = Package::rows(&rows).import().unwrap();
    assert_eq!(
        (out.first().rows.len(), out.first().cols.len()),
        (1_000, 26)
    );
    assert!(out.first().cells.is_empty());
}

#[test]
fn one_huge_shared_string() {
    let huge = "x".repeat(40_000);
    let package = Package::rows(r#"<row r="1"><c r="A1" t="s"><v>0</v></c></row>"#)
        .strings(&[&format!("<t>{huge}</t>")]);
    assert_eq!(refused(&package), Some(OfficeError::PayloadTooLarge));
}

/// Stored once, a text is written for every cell that names it.
#[test]
fn one_shared_string_in_many_cells() {
    let rows: String = (1..=100_000)
        .map(|row| format!(r#"<row r="{row}"><c r="A{row}" t="s"><v>0</v></c></row>"#))
        .collect();
    let text = "abcdefgh".repeat(4_000);
    let package = Package::rows(&rows).strings(&[&format!("<t>{text}</t>")]);
    assert_eq!(refused(&package), Some(OfficeError::PayloadTooLarge));
}

#[test]
fn a_formula_of_the_greatest_depth() {
    let deep = |n: usize| "ABS(".repeat(n) + "1" + &")".repeat(n);
    let far = "(".repeat(4_000) + "1" + &")".repeat(4_000);
    let rows = format!(
        r#"<row r="1"><c r="A1"><f>{}</f><v>1</v></c><c r="B1"><f>{}</f><v>2</v></c><c r="C1"><f>{far}</f><v>3</v></c></row>"#,
        deep(64),
        deep(65),
    );
    let out = Package::rows(&rows).import().unwrap();
    assert!(matches!(
        cell(out.first(), "A1"),
        Some(CellContent::Formula { .. })
    ));
    assert_eq!(cell(out.first(), "B1"), Some(&number(2.0)));
    assert_eq!(cell(out.first(), "C1"), Some(&number(3.0)));
    assert_eq!(out.dropped("formulas"), 2);
}

#[test]
fn a_defined_name_nested_without_end() {
    let deep = "(".repeat(100_000) + "1" + &")".repeat(100_000);
    let package = one().names(&format!(r#"<definedName name="Deep">{deep}</definedName>"#));
    let out = package.import().unwrap();
    assert!(out.workbook.names.is_empty());
    assert_eq!(out.dropped("formulas"), 1);
}

#[test]
fn ten_thousand_defined_names() {
    let names: String = (0..10_000)
        .map(|n| format!(r#"<definedName name="n_{n}">1</definedName>"#))
        .collect();
    assert_eq!(
        refused(&one().names(&names)),
        Some(OfficeError::PayloadTooLarge)
    );
}

#[test]
fn two_parts_with_one_name() {
    let mut bytes = one().set("xl/a.xml", "<a/>").set("xl/b.xml", "<b/>").zip();
    let mut at = 0;
    while at + 8 <= bytes.len() {
        if &bytes[at..at + 8] == b"xl/b.xml" {
            bytes[at + 3] = b'a';
        }
        at += 1;
    }
    assert_eq!(import("xlsx", &bytes).err(), Some(OfficeError::Invalid));
}

#[test]
fn a_relationship_out_of_the_package() {
    let package = one().replace(
        "xl/_rels/workbook.xml.rels",
        "worksheets/sheet1.xml",
        "../../../etc/passwd",
    );
    assert_eq!(refused(&package), Some(OfficeError::Invalid));
}

#[test]
fn an_array_formula_over_the_whole_sheet() {
    let rows = r#"<row r="1"><c r="A1"><f t="array" ref="A1:XFD1048576">1</f><v>4</v></c></row>"#;
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(cell(out.first(), "A1"), Some(&number(4.0)));
    assert_eq!(out.dropped("formulas"), 1);
}

#[test]
fn merges_of_the_whole_sheet() {
    let package = one().replace(
        SHEET,
        "</sheetData>",
        r#"</sheetData><mergeCells><mergeCell ref="A1:XFD1048576"/></mergeCells>"#,
    );
    assert_eq!(refused(&package), Some(OfficeError::PayloadTooLarge));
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
