#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What an XLSX import refuses by the content of the file, and what it never reads wrong.

mod support;

use achilles_office::OfficeError;
use achilles_sheet_codec::CellContent;
use support::package::*;
use support::*;

const VBA: &str = "http://schemas.microsoft.com/office/2006/relationships";

fn one() -> Package {
    Package::rows(r#"<row r="1"><c r="A1"><v>1</v></c></row>"#)
}

fn refused(package: &Package) -> Option<OfficeError> {
    package.import().err()
}

/// A package whose main part is `main`, of the type `main_type`.
fn document(main: &str, main_type: &str) -> Package {
    Package(vec![
        (
            TYPES.to_owned(),
            content_types(&format!("/{main}"), main_type),
        ),
        (ROOT_RELS.to_owned(), main_part(main)),
        (main.to_owned(), "<document/>".to_owned()),
    ])
}

// ---- Refused by content

#[test]
fn a_workbook_with_macros_under_the_name_of_one_without() {
    let macro_enabled = "application/vnd.ms-excel.sheet.macroEnabled.main+xml";
    let by_main_type = one().replace(TYPES, WORKBOOK_TYPE, macro_enabled);
    let by_part_type = one()
        .typed("xl/code.bin", "application/vnd.ms-office.vbaProject")
        .set("xl/code.bin", "code");
    let by_relationship = one().replace(
        WORKBOOK_RELS,
        "</Relationships>",
        &format!(
            r#"<Relationship Id="rIdV" Type="{VBA}/vbaProject" Target="code.bin"/></Relationships>"#
        ),
    );
    let macro_sheet = one().replace(
        WORKBOOK_RELS,
        "</Relationships>",
        &format!(r#"<Relationship Id="rIdM" Type="{VBA}/xlMacrosheet" Target="macros/a.xml"/></Relationships>"#),
    );
    for package in [by_main_type, by_part_type, by_relationship, macro_sheet] {
        assert_eq!(refused(&package), Some(OfficeError::UnsupportedMediaType));
    }
}

/// An encrypted workbook, as a workbook of the old binary format, is a compound file.
#[test]
fn an_encrypted_workbook() {
    let mut compound = vec![0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
    compound.resize(1_536, 0);
    assert_eq!(
        import("xlsx", &compound).err(),
        Some(OfficeError::UnsupportedMediaType)
    );
}

/// No office program locks single entries of the archive: it is a broken file.
#[test]
fn an_archive_with_locked_entries() {
    let mut bytes = one().zip();
    for at in 0..bytes.len() - 10 {
        // The flags of a local header and of a directory header.
        let flags = match bytes.get(at..at + 4) {
            Some(b"PK\x03\x04") => at + 6,
            Some(b"PK\x01\x02") => at + 8,
            _ => continue,
        };
        bytes[flags] |= 1;
    }
    assert_eq!(import("xlsx", &bytes).err(), Some(OfficeError::Invalid));
}

#[test]
fn another_office_file_under_the_name_of_a_workbook() {
    let word = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
    let slides =
        "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";
    let binary = "application/vnd.ms-excel.sheet.binary.macroEnabled.main";
    let open_document = Package(vec![
        (
            "mimetype".to_owned(),
            "application/vnd.oasis.opendocument.spreadsheet".to_owned(),
        ),
        ("content.xml".to_owned(), "<a/>".to_owned()),
    ]);
    for package in [
        document("word/document.xml", word),
        document("ppt/presentation.xml", slides),
        document("xl/workbook.bin", binary),
        open_document,
        Package(Vec::new()),
    ] {
        assert_eq!(refused(&package), Some(OfficeError::UnsupportedMediaType));
    }
}

// ---- Values

#[test]
fn a_value_that_is_no_number_is_not_read_as_0() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><v>abc</v></c><c r="B1"><v>1e400</v></c>"#,
        r#"<c r="C1"><v>1e-400</v></c><c r="D1"><v>NaN</v></c><c r="E1"><v> 5 </v></c>"#,
        r#"<c r="F1" t="n"/><c r="G1"><v></v></c><c r="H1" t="s"/></row>"#,
        r#"<row r="2"><c r="A2" t="b"><v>true</v></c><c r="B2" t="b"><v>yes</v></c>"#,
        r#"<c r="C2" t="b"/><c r="D2" t="b"><v>0</v></c></row>"#,
        r#"<row r="3"><c r="A3"><f t="dataTable" ref="A3" r1="A1"/><v>abc</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    let sheet = out.first();
    for (at, value) in [
        ("A1", "abc"),
        ("B1", "1e400"),
        ("C1", "1e-400"),
        ("D1", "NaN"),
        ("B2", "yes"),
        ("A3", "abc"),
    ] {
        assert_eq!(cell(sheet, at), Some(&text(value)), "{at}");
    }
    assert_eq!(cell(sheet, "E1"), Some(&number(5.0)));
    assert_eq!(cell(sheet, "A2"), Some(&CellContent::Bool(true)));
    assert_eq!(cell(sheet, "D2"), Some(&CellContent::Bool(false)));
    for at in ["F1", "G1", "H1", "C2"] {
        assert_eq!(cell(sheet, at), None, "{at}");
    }
    assert_eq!(out.dropped("formulas"), 1);
}

#[test]
fn a_cell_that_names_no_shared_string() {
    for value in ["x", "7", "-1", "1.0"] {
        let rows = format!(r#"<row r="1"><c r="A1" t="s"><v>{value}</v></c></row>"#);
        let package = Package::rows(&rows).strings(&["<t>a</t>"]);
        assert_eq!(refused(&package), Some(OfficeError::Invalid), "{value}");
    }
    let unknown = Package::rows(r#"<row r="1"><c r="A1" t="zz"><v>1</v></c></row>"#);
    assert_eq!(refused(&unknown), Some(OfficeError::Invalid));
}

#[test]
fn no_cell_holds_nul() {
    let shared = Package::rows(r#"<row r="1"><c r="A1" t="s"><v>0</v></c></row>"#)
        .strings(&["<t>a_x0000_b</t>"]);
    let result = Package::rows(r#"<row r="1"><c r="A1" t="str"><v>a_x0000_b</v></c></row>"#);
    let reference = Package::rows(&format!(r#"<row r="1">{}</row>"#, inline("A1", "a&#0;b")));
    for package in [shared, result] {
        assert_eq!(refused(&package), Some(OfficeError::Invalid));
    }
    // The XML guard refuses the reference before any cell is read.
    assert_eq!(refused(&reference), Some(OfficeError::UnsafeXml));
}

#[test]
fn shared_and_computed_text_that_starts_like_a_formula_stays_text() {
    let rows = concat!(
        r#"<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>"#,
        r#"<c r="C1" t="str"><v>=1+1</v></c></row>"#,
    );
    let out = Package::rows(rows)
        .strings(&["<t>=HYPERLINK(1)</t>", "<t>'quoted</t>"])
        .import()
        .unwrap();
    let sheet = out.first();
    // The document holds literal text behind a `'`.
    assert_eq!(cell(sheet, "A1"), Some(&text("=HYPERLINK(1)")));
    assert_eq!(cell(sheet, "B1"), Some(&text("'quoted")));
    assert_eq!(cell(sheet, "C1"), Some(&text("=1+1")));
}

// ---- Where the parts are

#[test]
fn the_parts_are_where_the_relationships_say() {
    let package = Package(vec![
        (TYPES.to_owned(), content_types("/book.xml", WORKBOOK_TYPE)),
        (ROOT_RELS.to_owned(), main_part("book.xml")),
        (
            "book.xml".to_owned(),
            workbook(r#"<sheet name="Rota" sheetId="4" r:id="a"/>"#),
        ),
        (
            "_rels/book.xml.rels".to_owned(),
            relationships(&relation("a", "worksheet", "tabs/one.xml")),
        ),
        (
            "tabs/one.xml".to_owned(),
            worksheet(&format!(
                r#"<sheetData><row r="1">{}</row></sheetData>"#,
                inline("A1", "Monday")
            )),
        ),
    ]);
    let out = package.import().unwrap();
    assert_eq!(cell(out.sheet("Rota"), "A1"), Some(&text("Monday")));
}

#[test]
fn a_workbook_in_the_strict_spelling() {
    let strict = "http://purl.oclc.org/ooxml/officeDocument/relationships";
    let package = one()
        .replace(ROOT_RELS, RELS, strict)
        .replace(WORKBOOK_RELS, RELS, strict);
    let out = package.import().unwrap();
    assert_eq!(cell(out.first(), "A1"), Some(&number(1.0)));
}

#[test]
fn two_parts_whose_names_differ_in_case() {
    let package = one().set("xl/Worksheets/Sheet1.xml", worksheet("<sheetData/>"));
    assert_eq!(refused(&package), Some(OfficeError::Invalid));
}

/// Files that would leave open what is read, or have one part read many times.
#[test]
fn a_workbook_whose_parts_are_not_one_each() {
    let second = format!(
        r#"<Relationship Id="rId9" Type="{RELS}/officeDocument" Target="xl/other.xml"/></Relationships>"#
    );
    let two_main_parts = one().replace(ROOT_RELS, "</Relationships>", &second);
    let no_tabs = Package::new(&[]);
    let two_tabs_on_one_part = Package::new(&[("a", "<sheetData/>"), ("b", "<sheetData/>")])
        .replace(WORKBOOK_RELS, "sheet2.xml", "sheet1.xml");
    let a_tab_outside = one().replace(
        WORKBOOK_RELS,
        r#"Target="worksheets/sheet1.xml""#,
        r#"Target="https://example.com/sheet1.xml" TargetMode="External""#,
    );
    let packages = [two_main_parts, no_tabs, two_tabs_on_one_part, a_tab_outside];
    for (number, package) in packages.into_iter().enumerate() {
        assert_eq!(refused(&package), Some(OfficeError::Invalid), "{number}");
    }
}

/// A cell with only a format goes to the importer as it stands, so a place it names has to be one.
#[test]
fn a_cell_without_content_and_without_a_place() {
    for cell in [
        r#"<c r=""/>"#,
        r#"<c r="A0"/>"#,
        r#"<c r="ZZZZ1"/>"#,
        r#"<c r="A1048577"/>"#,
    ] {
        let package = Package::rows(&format!(r#"<row r="1">{cell}</row>"#));
        assert_eq!(refused(&package), Some(OfficeError::Invalid), "{cell}");
    }
    for row in [r#"<row r="0"/>"#, r#"<row r="1048577"/>"#] {
        assert_eq!(
            refused(&Package::rows(row)),
            Some(OfficeError::Invalid),
            "{row}"
        );
    }
}
