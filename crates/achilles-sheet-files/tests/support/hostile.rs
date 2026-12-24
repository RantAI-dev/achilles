//! Files made to hurt, for the tests that read them in process and in the office child.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

use std::fmt::Write as _;

use achilles_office::OfficeError;

use super::package::*;

/// The smallest honest workbook.
pub fn one() -> Package {
    Package::rows(r#"<row r="1"><c r="A1"><v>1</v></c></row>"#)
}

pub fn too_many_entries() -> Vec<u8> {
    let mut package = one();
    for n in 0..2_000 {
        package = package.set(&format!("xl/media/{n}.png"), "");
    }
    package.zip()
}

pub fn a_high_expansion_ratio() -> Vec<u8> {
    let spaces = " ".repeat(20 << 20);
    one()
        .replace(SHEET, "<sheetData>", &format!("<sheetData>{spaces}"))
        .zip()
}

pub fn nested_elements() -> Vec<u8> {
    let deep = "<x>".repeat(300) + &"</x>".repeat(300);
    one()
        .replace(SHEET, "</sheetData>", &format!("</sheetData>{deep}"))
        .zip()
}

pub fn a_doctype_in_a_part_not_named_xml() -> Vec<u8> {
    let part = r#"<!DOCTYPE a [<!ENTITY e "x">]><worksheet/>"#;
    one()
        .set("xl/worksheets/sheet1.data", part)
        .replace(WORKBOOK_RELS, "sheet1.xml", "sheet1.data")
        .zip()
}

pub fn a_million_styled_empty_cells() -> Vec<u8> {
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
    Package::rows(&rows).zip()
}

/// A column format up to the last column a sheet can have.
pub fn a_format_for_every_column() -> Vec<u8> {
    let body = concat!(
        r#"<cols><col min="1" max="16384" style="3"/></cols>"#,
        r#"<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>"#,
    );
    Package::new(&[("Sheet1", body)]).zip()
}

pub fn one_huge_shared_string() -> Vec<u8> {
    let huge = "x".repeat(40_000);
    Package::rows(r#"<row r="1"><c r="A1" t="s"><v>0</v></c></row>"#)
        .strings(&[&format!("<t>{huge}</t>")])
        .zip()
}

/// Stored once, a text is written for every cell that names it.
pub fn one_shared_string_in_many_cells() -> Vec<u8> {
    let rows: String = (1..=100_000)
        .map(|row| format!(r#"<row r="{row}"><c r="A{row}" t="s"><v>0</v></c></row>"#))
        .collect();
    let text = "abcdefgh".repeat(4_000);
    Package::rows(&rows)
        .strings(&[&format!("<t>{text}</t>")])
        .zip()
}

/// A1 as deep as a formula may be, B1 one deeper, C1 far deeper.
pub fn a_formula_of_the_greatest_depth() -> Vec<u8> {
    let deep = |n: usize| "ABS(".repeat(n) + "1" + &")".repeat(n);
    let far = "(".repeat(4_000) + "1" + &")".repeat(4_000);
    let rows = format!(
        r#"<row r="1"><c r="A1"><f>{}</f><v>1</v></c><c r="B1"><f>{}</f><v>2</v></c><c r="C1"><f>{far}</f><v>3</v></c></row>"#,
        deep(64),
        deep(65),
    );
    Package::rows(&rows).zip()
}

pub fn a_defined_name_nested_without_end() -> Vec<u8> {
    let deep = "(".repeat(100_000) + "1" + &")".repeat(100_000);
    one()
        .names(&format!(r#"<definedName name="Deep">{deep}</definedName>"#))
        .zip()
}

pub fn ten_thousand_defined_names() -> Vec<u8> {
    let names: String = (0..10_000)
        .map(|n| format!(r#"<definedName name="n_{n}">1</definedName>"#))
        .collect();
    one().names(&names).zip()
}

pub fn a_long_sheet_name_with_a_backtick() -> Vec<u8> {
    Package::new(&[("Plans ` for the whole of next year 2027", "<sheetData/>")]).zip()
}

pub fn two_parts_with_one_name() -> Vec<u8> {
    let mut bytes = one().set("xl/a.xml", "<a/>").set("xl/b.xml", "<b/>").zip();
    let mut at = 0;
    while at + 8 <= bytes.len() {
        if &bytes[at..at + 8] == b"xl/b.xml" {
            bytes[at + 3] = b'a';
        }
        at += 1;
    }
    bytes
}

pub fn a_relationship_out_of_the_package() -> Vec<u8> {
    one()
        .replace(
            WORKBOOK_RELS,
            "worksheets/sheet1.xml",
            "../../../etc/passwd",
        )
        .zip()
}

/// Text that does not compress, so a large part stays within the expansion ratio.
pub fn padding(bytes: usize) -> String {
    let mut state = 0x2545_F491_4F6C_DD1D_u64;
    let next = |_| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        char::from(b'!' + (state % 90) as u8)
    };
    (0..bytes).map(next).collect()
}

pub fn past_the_event_limit() -> Vec<u8> {
    let parts = "<x/>".repeat(1_000_000);
    Package::rows(r#"<row r="1"><c r="A1" t="s"><v>0</v></c></row>"#)
        .strings(&[&format!("<t>a</t>{parts}")])
        .set("docProps/pad.bin", padding(200_000))
        .zip()
}

pub fn past_the_element_limit() -> Vec<u8> {
    let elements = "<x/>".repeat(3_000_000);
    one()
        .replace(
            "xl/styles.xml",
            "</styleSheet>",
            &format!("<extLst>{elements}</extLst></styleSheet>"),
        )
        .set("docProps/pad.bin", padding(400_000))
        .zip()
}

/// Many names, and many formulas that each look many of them up.
pub fn names_looked_up_by_many_formulas() -> Vec<u8> {
    let tail = "x".repeat(245);
    let names: String = (0..2_000)
        .map(|n| format!(r#"<definedName name="n{n:04}{tail}">Sheet1!$B$1</definedName>"#))
        .collect();
    let formula = vec![format!("n1999{tail}"); 30].join("+");
    let rows: String = (1..=60)
        .map(|row| format!(r#"<row r="{row}"><c r="A{row}"><f>{formula}</f><v>7</v></c></row>"#))
        .collect();
    Package::rows(&rows)
        .names(&names)
        .set("docProps/pad.bin", padding(100_000))
        .zip()
}

/// A workbook counting from 1904 asks for the format of every number.
pub fn many_number_formats_of_a_workbook_from_1904() -> Vec<u8> {
    let formats: String = (0..100_000)
        .map(|n| {
            format!(
                r#"<numFmt numFmtId="{}" formatCode="yyyy-mm-dd"/>"#,
                200 + n
            )
        })
        .collect();
    let rows: String = (1..=100_000)
        .map(|row| format!(r#"<row r="{row}"><c r="A{row}" s="5"><v>1</v></c></row>"#))
        .collect();
    let used = r#"<xf borderId="1"/><xf numFmtId="100199"/></cellXfs>"#;
    Package::rows(&rows)
        .replace(
            WORKBOOK,
            "<sheets>",
            r#"<workbookPr date1904="1"/><sheets>"#,
        )
        .replace(
            "xl/styles.xml",
            "<fonts>",
            &format!("<numFmts>{formats}</numFmts><fonts>"),
        )
        .replace("xl/styles.xml", r#"<xf borderId="1"/></cellXfs>"#, used)
        .set("docProps/pad.bin", padding(200_000))
        .zip()
}

/// A file and the refusal it gets, `None` for one that is read.
pub type Hostile = (fn() -> Vec<u8>, Option<OfficeError>);

/// Every file the reader has to survive.
pub const EVERY: [Hostile; 18] = [
    (too_many_entries, Some(OfficeError::PayloadTooLarge)),
    (a_high_expansion_ratio, Some(OfficeError::PayloadTooLarge)),
    (nested_elements, Some(OfficeError::Invalid)),
    (
        a_doctype_in_a_part_not_named_xml,
        Some(OfficeError::UnsafeXml),
    ),
    (a_million_styled_empty_cells, None),
    (a_format_for_every_column, None),
    (one_huge_shared_string, Some(OfficeError::PayloadTooLarge)),
    (
        one_shared_string_in_many_cells,
        Some(OfficeError::PayloadTooLarge),
    ),
    (a_formula_of_the_greatest_depth, None),
    (a_defined_name_nested_without_end, None),
    (
        ten_thousand_defined_names,
        Some(OfficeError::PayloadTooLarge),
    ),
    (a_long_sheet_name_with_a_backtick, None),
    (two_parts_with_one_name, Some(OfficeError::Invalid)),
    (
        a_relationship_out_of_the_package,
        Some(OfficeError::Invalid),
    ),
    (past_the_event_limit, Some(OfficeError::PayloadTooLarge)),
    (past_the_element_limit, Some(OfficeError::PayloadTooLarge)),
    (names_looked_up_by_many_formulas, None),
    (many_number_formats_of_a_workbook_from_1904, None),
];
