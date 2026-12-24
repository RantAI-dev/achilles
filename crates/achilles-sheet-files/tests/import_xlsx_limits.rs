#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What a part of an XLSX file may hold, and that an honest large one is within it.

mod support;

use std::fmt::Write as _;

use achilles_office::OfficeError;
use support::hostile::*;
use support::package::*;

fn refused(package: Package) -> Option<OfficeError> {
    let padding = padding(400_000);
    package.set("docProps/pad.bin", padding).import().err()
}

/// Each on a thread of its own, as each is large.
fn all_refused<const N: usize>(packages: [Package; N]) {
    std::thread::scope(|scope| {
        for (number, package) in packages.into_iter().enumerate() {
            scope.spawn(move || {
                let code = refused(package);
                assert_eq!(code, Some(OfficeError::PayloadTooLarge), "{number}");
            });
        }
    });
}

#[test]
fn the_event_limit_of_an_element() {
    let many = "<x/>".repeat(500_001);
    let string = Package::rows(r#"<row r="1"><c r="A1" t="s"><v>0</v></c></row>"#)
        .strings(&[&format!("<t>a</t>{many}")]);
    let cell = Package::rows(&format!(
        r#"<row r="1"><c r="A1" t="inlineStr"><is><t>a</t>{many}</is></c></row>"#
    ));
    let formula = "a&amp;".repeat(250_001);
    let name = one().names(&format!(r#"<definedName name="n">{formula}</definedName>"#));
    all_refused([string, cell, name]);
}

/// Every part the importer builds a tree of, and the rows of a sheet, which it keeps.
#[test]
fn the_element_limit_of_a_part() {
    let many = "<x/>".repeat(2_000_001);
    let strings = Package::rows("").strings(&[]).replace(
        "xl/sharedStrings.xml",
        "</sst>",
        &format!("{many}</sst>"),
    );
    let styles = one().replace(
        "xl/styles.xml",
        "</styleSheet>",
        &format!("<extLst>{many}</extLst></styleSheet>"),
    );
    let theme = one()
        .related("rIdTh", "theme", "theme/theme1.xml")
        .set("xl/theme/theme1.xml", format!("<theme>{many}</theme>"));
    let workbook = one().replace(
        WORKBOOK,
        "</sheets>",
        &format!("</sheets><extLst>{many}</extLst>"),
    );
    let table = one()
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relation("rId1", "table", "../tables/table1.xml")),
        )
        .set("xl/tables/table1.xml", format!("<table>{many}</table>"));
    let beside_the_data = Package::new(&[(
        "Sheet1",
        &format!("<sheetViews>{many}</sheetViews><sheetData/>"),
    )]);
    let rows = Package::rows(&format!(r#"<row r="1">{many}</row>"#));
    all_refused([
        strings,
        styles,
        theme,
        workbook,
        table,
        beside_the_data,
        rows,
    ]);
}

#[test]
fn the_attribute_limit_of_a_part() {
    let many = r#"<x a="" b="" c="" d=""/>"#.repeat(500_001);
    let styles = one().replace(
        "xl/styles.xml",
        "</styleSheet>",
        &format!("<extLst>{many}</extLst></styleSheet>"),
    );
    let theme = one()
        .related("rIdTh", "theme", "theme/theme1.xml")
        .set("xl/theme/theme1.xml", format!("<theme>{many}</theme>"));
    all_refused([styles, theme]);
}

#[test]
fn an_honest_large_workbook_reads() {
    let runs: String = (0..400)
        .map(|n| format!(r#"<r><rPr><b/><sz val="11"/></rPr><t>w{n} </t></r>"#))
        .collect();
    let mut rows = String::new();
    for row in 1..=10_000 {
        write!(rows, r#"<row r="{row}">"#).unwrap();
        for col in 0..25 {
            let at = format!("{}{row}", char::from(b'A' + col));
            if row == 1 && col == 0 {
                write!(rows, r#"<c r="{at}" t="inlineStr"><is>{runs}</is></c>"#).unwrap();
            } else {
                write!(rows, r#"<c r="{at}"><v>{row}.{col}</v></c>"#).unwrap();
            }
        }
        rows.push_str("</row>");
    }
    // Sections a sheet document does not hold, longer than any element it keeps may be.
    let links: String = (1..=60_000)
        .map(|n| format!(r#"<hyperlink ref="A{n}" r:id="rId{n}"></hyperlink>"#))
        .collect();
    let rules: String = (1..=110_000)
        .map(|n| {
            format!(r#"<dataValidation sqref="A{n}"><formula1>{n}</formula1></dataValidation>"#)
        })
        .collect();
    let body = format!(
        "<sheetData>{rows}</sheetData><dataValidations>{rules}</dataValidations><hyperlinks>{links}</hyperlinks>"
    );
    let out = Package::new(&[("Sheet1", &body)]).import().unwrap();
    assert_eq!(out.first().cells.len(), 250_000);
    assert_eq!(out.dropped("richText"), 1);
    assert_eq!(out.dropped("hyperlinks"), 60_000);
    assert_eq!(out.dropped("dataValidations"), 110_000);
}
