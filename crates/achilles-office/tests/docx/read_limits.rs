//! The limits, and what a hostile file cannot do.

use achilles_office::OfficeError;
use achilles_office::docx::read_docx;
use serde_json::json;
use zip::CompressionMethod;

use super::read_support::*;
use super::*;

fn refused(bytes: &[u8]) -> OfficeError {
    read_docx(bytes).unwrap_err()
}

#[test]
fn a_doctype_or_an_entity_is_refused() {
    let word = Word::new("");
    let declared = "<!DOCTYPE w [<!ENTITY a \"aaaa\">]><w:document/>";
    assert_eq!(
        refused(&word.with_document(declared.as_bytes())),
        OfficeError::UnsafeXml
    );
    let entity = root(
        "document",
        "<w:body><w:p><w:r><w:t>&more;</w:t></w:r></w:p></w:body>",
    );
    assert_eq!(
        refused(&word.with_document(entity.as_bytes())),
        OfficeError::UnsafeXml
    );
}

#[test]
fn a_document_nested_ten_thousand_deep_is_refused() {
    let body = "<w:sdt>".repeat(10_000) + &"</w:sdt>".repeat(10_000);
    assert_eq!(
        refused(&Word::new(&body).bytes()),
        OfficeError::PayloadTooLarge
    );
}

#[test]
fn numbers_out_of_every_range_are_taken_in() {
    let huge = "99999999999999999999";
    let max = i64::MAX;
    let numbering = format!(
        "<w:abstractNum w:abstractNumId=\"{max}\"><w:lvl w:ilvl=\"0\"><w:start w:val=\"{max}\"/>\
         <w:numFmt w:val=\"decimal\"/><w:pPr><w:ind w:left=\"{max}\"/></w:pPr></w:lvl>\
         <w:lvl w:ilvl=\"{huge}\"/></w:abstractNum>\
         <w:num w:numId=\"{max}\"><w:abstractNumId w:val=\"{max}\"/></w:num>"
    );
    let numbered = |level: &str| {
        let list =
            format!("<w:numPr><w:ilvl w:val=\"{level}\"/><w:numId w:val=\"{max}\"/></w:numPr>");
        wp(&list, &run("", "n"))
    };
    let body = [
        numbered("0"),
        numbered("0"),
        numbered("-4"),
        numbered(huge),
        numbered(&max.to_string()),
        wp(
            &format!("<w:ind w:left=\"-{huge}\"/><w:outlineLvl w:val=\"-1\"/>"),
            &run("", "p"),
        ),
        wp(&format!("<w:ind w:left=\"{}\"/>", i64::MIN), &run("", "q")),
    ]
    .concat();
    let imported = read(&Word::new(&body).numbering(&numbering));
    assert_eq!(imported.doc.content[0].attrs["start"], json!(1_000_000));
}

/// A small fixed generator, so that a failure is the same every time.
struct Random(u64);

impl Random {
    fn below(&mut self, bound: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % bound
    }
}

#[test]
fn generated_bodies_never_panic_and_read_into_valid_documents() {
    const NAMES: [&str; 34] = [
        "p",
        "r",
        "t",
        "pPr",
        "rPr",
        "pStyle",
        "numPr",
        "numId",
        "ilvl",
        "tbl",
        "tr",
        "tc",
        "tcPr",
        "gridSpan",
        "vMerge",
        "hyperlink",
        "fldChar",
        "instrText",
        "br",
        "tab",
        "ins",
        "del",
        "sdt",
        "sdtContent",
        "drawing",
        "pict",
        "b",
        "i",
        "ind",
        "jc",
        "outlineLvl",
        "footnoteReference",
        "sectPr",
        "fldSimple",
    ];
    const VALUES: [&str; 14] = [
        "0",
        "1",
        "2",
        "-1",
        "99999999999",
        "begin",
        "separate",
        "end",
        "Quote",
        "Code",
        "Heading1",
        "center",
        "page",
        "BlockSeparator",
    ];
    let numbering = levels(0, "decimal", "%1.", "") + &instance(1, 0, "") + &instance(2, 0, "");
    let mut random = Random(0x5eed);
    for _ in 0..400 {
        let mut body = String::new();
        let mut open: Vec<&str> = Vec::new();
        for _ in 0..random.below(200) {
            match random.below(5) {
                0 | 1 if open.len() < 40 => {
                    let name = NAMES[random.below(NAMES.len())];
                    let value = VALUES[random.below(VALUES.len())];
                    let attribute = ["val", "fldCharType", "type", "left"][random.below(4)];
                    body.push_str(&format!("<w:{name} w:{attribute}=\"{value}\">"));
                    open.push(name);
                }
                2 => body.push_str("text "),
                _ => {
                    if let Some(name) = open.pop() {
                        body.push_str(&format!("</w:{name}>"));
                    }
                }
            }
        }
        while let Some(name) = open.pop() {
            body.push_str(&format!("</w:{name}>"));
        }
        if let Ok(imported) = read_docx(&Word::new(&body).numbering(&numbering).bytes()) {
            assert_eq!(validate_doc(&imported.doc), Ok(()), "{body}");
        }
    }
}

#[test]
fn a_part_over_its_size_is_refused() {
    // Deflated, so the file itself is small: it is the part that is too big.
    let unit = |at: usize| format!("{at:016}{}", "a".repeat(240));
    let text: String = (0..=(32 << 20) / 256).map(unit).collect();
    let document = root("document", &format!("<w:body>{}</w:body>", line(&text)));
    let parts = vec![("word/document.xml".to_owned(), document.into_bytes())];
    let bytes = package_as(parts, CompressionMethod::Deflated);
    assert!(bytes.len() < 4 << 20);
    assert_eq!(refused(&bytes), OfficeError::PayloadTooLarge);
}

#[test]
fn a_file_over_the_archive_limits_is_refused() {
    let many = (0..2_001)
        .map(|at| (format!("x/{at}"), Vec::new()))
        .collect();
    assert_eq!(refused(&package(many)), OfficeError::PayloadTooLarge);
    let zeros = vec![("x/zeros".to_owned(), vec![0; 8 << 20])];
    let bytes = package_as(zeros, CompressionMethod::Deflated);
    assert_eq!(refused(&bytes), OfficeError::PayloadTooLarge);
}

#[test]
fn a_part_with_too_many_relationships_is_refused() {
    let linked = |count: usize| {
        (0..count).fold(Word::new(&line("a")), |word, at| {
            word.outside(&format!("l{at}"), "https://example.com/")
        })
    };
    assert!(read_docx(&linked(10_000).bytes()).is_ok());
    assert_eq!(
        refused(&linked(10_001).bytes()),
        OfficeError::PayloadTooLarge
    );
}

#[test]
fn more_elements_or_attributes_than_the_reader_keeps_are_refused() {
    // The elements of every part count together: the body alone is within the limit here.
    let elements = "<w:x/>".repeat(799_000);
    assert!(read_docx(&Word::new(&elements).bytes()).is_ok());
    let styles = "<w:x/>".repeat(1_000);
    assert_eq!(
        refused(&Word::new(&elements).styles(&styles).bytes()),
        OfficeError::PayloadTooLarge
    );
    let attributes = "<w:x w:a=\"\" w:b=\"\"/>".repeat(500_001);
    assert_eq!(
        refused(&Word::new(&attributes).bytes()),
        OfficeError::PayloadTooLarge
    );
}

#[test]
fn more_nodes_or_top_blocks_than_the_schema_takes_are_refused() {
    let blocks = |count: usize| Word::new(&"<w:p/>".repeat(count)).bytes();
    assert!(read_docx(&blocks(20_000)).is_ok());
    assert_eq!(refused(&blocks(20_001)), OfficeError::PayloadTooLarge);
    // A line break and a letter are two nodes, in one paragraph.
    let breaks = "<w:br/><w:t>a</w:t>".repeat(50_000);
    let body = format!("<w:p><w:r>{breaks}</w:r></w:p>");
    assert_eq!(
        refused(&Word::new(&body).bytes()),
        OfficeError::PayloadTooLarge
    );
}

#[test]
fn the_tree_at_the_greatest_depth_survives_json() {
    let numbering = levels(0, "bullet", "o", "") + &instance(1, 0, "");
    let mut body: String = (0..9).map(|level| item(1, level, "x")).collect();
    body.push_str(&wp(
        "<w:pStyle w:val=\"Quote\"/><w:ind w:left=\"20000\"/>",
        "<w:r><w:t>q</w:t><w:br/></w:r>",
    ));
    let imported = read(&Word::new(&body).numbering(&numbering));
    let json = serde_json::to_string(&imported.doc).unwrap();
    assert_eq!(serde_json::from_str::<PmNode>(&json).unwrap(), imported.doc);
}
