//! The package: its parts and relationships, its limits and hostile input.

use achilles_office::OfficeError;
use achilles_office::docx::PictureKind;
use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::relationship::Target;
use achilles_office::ooxml::xml_in::{Node, XmlReader};
use serde_json::{Value, json};

use super::*;

const SRC: &str = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";

pub(super) fn rich_pictures() -> BTreeMap<String, Picture> {
    let picture = Picture {
        kind: PictureKind::Png,
        data: b"pixels".to_vec(),
        width: 4,
        height: 3,
    };
    BTreeMap::from([(SRC.to_owned(), picture)])
}

/// Every element and every optional property the writer has.
pub(super) fn rich() -> PmNode {
    let all = ["bold", "italic", "strike", "underline"];
    let mut marks: Vec<Value> = all.iter().map(|kind| json!({ "type": kind })).collect();
    marks.push(json!({ "type": "link", "attrs": { "href": "https://example.com/" } }));
    let item = |content: Value| node("listItem", content);
    let ordered = json!({ "type": "orderedList", "attrs": { "start": 3 },
                          "content": [item(json!([para("o")]))] });
    let tasks = node(
        "taskList",
        json!([{ "type": "taskItem", "attrs": { "checked": true }, "content": [para("t")] }]),
    );
    let header = json!({ "type": "tableHeader",
        "attrs": { "colspan": 2, "rowspan": 2, "colwidth": [100, 100], "align": "center" },
        "content": [
            node("blockquote", json!([
                node("bulletList", json!([item(json!([para("q")]))])),
                { "type": "horizontalRule" },
            ])),
        ] });
    let table = node(
        "table",
        json!([
            node("tableRow", json!([header])),
            node("tableRow", json!([])),
        ]),
    );
    doc(json!([
        { "type": "heading", "attrs": { "level": 6 }, "content": [text("h")] },
        node("paragraph", json!([
            { "type": "text", "text": "marked", "marks": marks },
            marked("code", &["code"]),
            { "type": "hardBreak" },
        ])),
        ordered,
        tasks,
        { "type": "codeBlock", "content": [text("a\tb\nc")] },
        node("blockquote", json!([table])),
        { "type": "image", "attrs": { "src": SRC, "alt": "alt", "title": "title" } },
    ]))
}

#[test]
fn every_reference_resolves_and_every_xml_part_reads() {
    let written = write_with(&rich(), rich_pictures());
    let entries = extract_safe_entries(&written.bytes, OfficeFormat::Docx).unwrap();
    for entry in &entries {
        if entry.name.ends_with(".xml") || entry.name.ends_with(".rels") {
            let mut reader = XmlReader::new(&entry.data, &[]).unwrap();
            while reader.next_node().unwrap() != Node::Eof {}
        }
    }
    let package = PackageReader::new(entries).unwrap();
    let main = package.main_part().unwrap();
    assert_eq!(main.as_str(), "/word/document.xml");
    assert_eq!(
        package.content_type(&main),
        Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml")
    );
    let relationships = package.relationships(Some(&main)).unwrap();
    let mut kinds = Vec::new();
    for relationship in &relationships {
        kinds.push(relationship.type_uri().rsplit('/').next().unwrap());
        match relationship.target().unwrap() {
            Target::Part(name) => {
                assert!(package.contains(&name), "{}", name.as_str());
                let kind = relationship.type_uri().rsplit('/').next().unwrap();
                let content_type = match kind {
                    "image" => "image/png".to_owned(),
                    other => format!(
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.{other}+xml"
                    ),
                };
                assert_eq!(package.content_type(&name), Some(content_type.as_str()));
            }
            Target::External(address) => assert_eq!(address, "https://example.com/"),
        }
    }
    kinds.sort_unstable();
    assert_eq!(kinds, ["hyperlink", "image", "numbering", "styles"]);
    let document = part(&written, "word/document.xml");
    let used: Vec<&str> = ["r:id=\"", "r:embed=\""]
        .iter()
        .flat_map(|attribute| document.split(attribute).skip(1))
        .map(|rest| rest.split('"').next().unwrap())
        .collect();
    assert_eq!(used.len(), 2);
    for id in used {
        assert!(relationships.iter().any(|one| one.id() == id), "{id}");
    }
}

#[test]
fn a_document_without_lists_has_no_numbering_part() {
    let written = write(&doc(json!([para("a")])));
    let names: Vec<String> = parts(&written.bytes).into_keys().collect();
    assert_eq!(
        names,
        [
            "[Content_Types].xml",
            "_rels/.rels",
            "word/_rels/document.xml.rels",
            "word/document.xml",
            "word/styles.xml",
        ]
    );
    assert!(!part(&written, "word/_rels/document.xml.rels").contains("numbering"));
}

#[test]
fn the_root_declares_its_namespaces_and_the_page_is_a4() {
    let document = part(&write(&doc(json!([para("a")]))), "word/document.xml");
    assert_eq!(
        document,
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\r\n\
         <w:document \
         xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
         xmlns:wp=\"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing\" \
         xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
         xmlns:pic=\"http://schemas.openxmlformats.org/drawingml/2006/picture\">\
         <w:body><w:p><w:r><w:t>a</w:t></w:r></w:p><w:sectPr>\
         <w:pgSz w:w=\"11906\" w:h=\"16838\"/>\
         <w:pgMar w:top=\"1440\" w:right=\"1440\" w:bottom=\"1440\" w:left=\"1440\" \
         w:header=\"708\" w:footer=\"708\" w:gutter=\"0\"/>\
         </w:sectPr></w:body></w:document>"
    );
}

#[test]
fn the_styles_are_the_ones_a_reader_expects() {
    let styles = part(&write(&doc(json!([para("a")]))), "word/styles.xml");
    let defaults = "<w:docDefaults><w:rPrDefault><w:rPr>\
        <w:rFonts w:ascii=\"Calibri\" w:hAnsi=\"Calibri\"/><w:sz w:val=\"22\"/>\
        </w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>\
        <w:spacing w:after=\"120\" w:line=\"276\" w:lineRule=\"auto\"/>\
        </w:pPr></w:pPrDefault></w:docDefaults>";
    assert!(styles.contains(defaults), "{styles}");
    let style = |kind: &str, id: &str, rest: &str| {
        format!("<w:style w:type=\"{kind}\" w:styleId=\"{id}\">{rest}</w:style>")
    };
    let based = |name: &str, rest: &str| {
        format!("<w:name w:val=\"{name}\"/><w:basedOn w:val=\"Normal\"/>{rest}")
    };
    let heading = |level: u32, size: u32, italic: &str| {
        let outline = level - 1;
        style(
            "paragraph",
            &format!("Heading{level}"),
            &based(
                &format!("heading {level}"),
                &format!(
                    "<w:next w:val=\"Normal\"/><w:qFormat/>\
                     <w:pPr><w:outlineLvl w:val=\"{outline}\"/></w:pPr>\
                     <w:rPr><w:b/>{italic}<w:sz w:val=\"{size}\"/>\
                     <w:szCs w:val=\"{size}\"/></w:rPr>"
                ),
            ),
        )
    };
    let shade = "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"F2F2F2\"/>";
    let font = "<w:rFonts w:ascii=\"Consolas\" w:hAnsi=\"Consolas\"/>";
    let expected = [
        "<w:style w:type=\"paragraph\" w:styleId=\"Normal\" w:default=\"1\">\
         <w:name w:val=\"Normal\"/><w:qFormat/></w:style>"
            .to_owned(),
        [32, 28, 26, 24, 22]
            .iter()
            .zip(1..)
            .map(|(size, level)| heading(level, *size, ""))
            .collect(),
        heading(6, 22, "<w:i/>"),
        style(
            "paragraph",
            "Quote",
            &based(
                "Quote",
                "<w:qFormat/><w:pPr><w:ind w:left=\"720\"/></w:pPr><w:rPr><w:i/></w:rPr>",
            ),
        ),
        style(
            "paragraph",
            "Code",
            &based(
                "Code",
                &format!(
                    "<w:qFormat/><w:pPr>{shade}</w:pPr><w:rPr>{font}<w:sz w:val=\"20\"/>\
                     <w:szCs w:val=\"20\"/></w:rPr>"
                ),
            ),
        ),
        style(
            "paragraph",
            "TableHeading",
            &based("Table Heading", "<w:rPr><w:b/></w:rPr>"),
        ),
        style(
            "paragraph",
            "BlockSeparator",
            &based(
                "Block Separator",
                "<w:pPr><w:spacing w:after=\"0\"/></w:pPr>\
                 <w:rPr><w:sz w:val=\"8\"/><w:szCs w:val=\"8\"/></w:rPr>",
            ),
        ),
        style(
            "character",
            "InlineCode",
            &format!("<w:name w:val=\"Inline Code\"/><w:rPr>{font}{shade}</w:rPr>"),
        ),
        style(
            "character",
            "Hyperlink",
            "<w:name w:val=\"Hyperlink\"/>\
             <w:rPr><w:color w:val=\"0563C1\"/><w:u w:val=\"single\"/></w:rPr>",
        ),
    ]
    .concat();
    assert!(
        styles.ends_with(&format!("</w:docDefaults>{expected}</w:styles>")),
        "{styles}"
    );
}

#[test]
fn the_same_input_gives_the_same_bytes() {
    assert_eq!(
        write_with(&rich(), rich_pictures()),
        write_with(&rich(), rich_pictures())
    );
}

#[test]
fn markup_in_text_and_attributes_is_escaped() {
    let hostile = "<&\">";
    let written = write_with(
        &doc(json!([
            para(hostile),
            { "type": "image", "attrs": { "src": SRC, "alt": hostile, "title": hostile } },
            node("paragraph", json!([{ "type": "text", "text": "l", "marks": [{ "type": "link",
                "attrs": { "href": "https://example.com/?a=<&\"", "title": hostile } }] }])),
        ])),
        rich_pictures(),
    );
    let document = part(&written, "word/document.xml");
    assert!(document.contains("<w:t>&lt;&amp;\"&gt;</w:t>"));
    assert!(document.contains("descr=\"&lt;&amp;&quot;&gt;\" title=\"&lt;&amp;&quot;&gt;\""));
    assert!(document.contains("w:tooltip=\"&lt;&amp;&quot;&gt;\""));
    assert!(
        part(&written, "word/_rels/document.xml.rels")
            .contains("Target=\"https://example.com/?a=&lt;&amp;&quot;\"")
    );
    let mut reader = XmlReader::new(document.as_bytes(), &[]).unwrap();
    while reader.next_node().unwrap() != Node::Eof {}
}

#[test]
fn output_over_the_cap_is_payload_too_large() {
    let size = write(&rich()).bytes.len() as u64;
    assert!(write_docx(&rich(), BTreeMap::new(), size).is_ok());
    assert_eq!(
        write_docx(&rich(), BTreeMap::new(), size - 1),
        Err(OfficeError::PayloadTooLarge)
    );
}

#[test]
fn a_document_at_the_depth_limit_is_written() {
    // 32 levels below the document: 15 lists with their items, a quote and its paragraph.
    let mut nested = node("blockquote", json!([para("deep")]));
    for _ in 0..15 {
        nested = node(
            "bulletList",
            json!([node("listItem", json!([para("x"), nested]))]),
        );
    }
    let written = write(&doc(json!([nested])));
    assert!(part(&written, "word/document.xml").contains(">deep<"));

    // The same depth in nested tables, which nest in the file too.
    let mut tables = para("cell");
    for _ in 0..10 {
        let cell = node("tableCell", json!([tables]));
        tables = node("table", json!([node("tableRow", json!([cell]))]));
    }
    let written = write(&doc(json!([tables])));
    let xml = part(&written, "word/document.xml");
    let mut reader = XmlReader::new(xml.as_bytes(), &[]).unwrap();
    while reader.next_node().unwrap() != Node::Eof {}
    assert_eq!(xml.matches("<w:tbl>").count(), 10);
}

#[test]
fn a_document_with_the_most_blocks_is_written() {
    let blocks: Vec<Value> = (0..20_000).map(|at| para(&at.to_string())).collect();
    let written = write(&doc(json!(blocks)));
    assert_eq!(
        part(&written, "word/document.xml").matches("<w:p>").count(),
        20_000
    );
}

#[test]
fn a_document_deeper_than_any_schema_is_refused_and_not_a_crash() {
    let mut deep: PmNode = serde_json::from_value(para("deep")).unwrap();
    for _ in 0..50_000 {
        let mut quote: PmNode = serde_json::from_value(json!({ "type": "blockquote" })).unwrap();
        quote.content.push(deep);
        deep = quote;
    }
    let mut root = unchecked(json!([]));
    root.content.push(deep);
    let error = write_docx(&root, BTreeMap::new(), MAX).unwrap_err();
    assert_eq!(error.code(), "internal");
}
