//! The package of a Word document: its parts, their relationships and the page.

mod blocks;
mod inline;
mod numbering;
mod picture;
mod styles;
mod table;

use std::collections::BTreeMap;

use achilles_doc_codec::PmNode;
use serde_json::Value;

use crate::docx::{Picture, Written};
use crate::error::OfficeError;
use crate::ooxml::package_write::PackageWriter;
use crate::ooxml::relationship;
use crate::ooxml::xml_in::namespace;
use crate::ooxml::xml_out::{XmlWriter, document as xml_document};
use crate::payload::Dropped;
use crate::xml::is_xml_char;

const DOCUMENT_PART: &str = "word/document.xml";
const STYLES_PART: &str = "word/styles.xml";
const NUMBERING_PART: &str = "word/numbering.xml";

const MAIN_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const STYLES_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml";
const NUMBERING_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml";

const PICTURE_NAMESPACE: &str = "http://schemas.openxmlformats.org/drawingml/2006/picture";
const DOCUMENT_NAMESPACES: [(&str, &str); 5] = [
    ("xmlns:w", namespace::WORDPROCESSING),
    ("xmlns:r", namespace::RELATIONSHIPS),
    (
        "xmlns:wp",
        "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    ),
    ("xmlns:a", namespace::DRAWING),
    ("xmlns:pic", PICTURE_NAMESPACE),
];

/// A4 with one inch margins, in twentieths of a point.
const PAGE_SIZE: [(&str, &str); 2] = [("w:w", "11906"), ("w:h", "16838")];
const PAGE_MARGINS: [(&str, &str); 7] = [
    ("w:top", "1440"),
    ("w:right", "1440"),
    ("w:bottom", "1440"),
    ("w:left", "1440"),
    ("w:header", "708"),
    ("w:footer", "708"),
    ("w:gutter", "0"),
];

/// What the walk through the document collects for the other parts.
struct State {
    package: PackageWriter,
    numbering: numbering::Numbering,
    pictures: picture::Pictures,
    /// Relationship id by external address.
    links: BTreeMap<String, String>,
    internal_links: u32,
}

pub(super) fn document(
    doc: &PmNode,
    pictures: BTreeMap<String, Picture>,
    max_bytes: u64,
) -> Result<Written, OfficeError> {
    let mut package = PackageWriter::new();
    package.relate(None, &relationship::kind("officeDocument"), DOCUMENT_PART)?;
    package.relate(
        Some(DOCUMENT_PART),
        &relationship::kind("styles"),
        STYLES_PART,
    )?;
    let mut state = State {
        package,
        numbering: numbering::Numbering::default(),
        pictures: picture::Pictures::new(pictures),
        links: BTreeMap::new(),
        internal_links: 0,
    };
    let body = xml_document("w:document", &DOCUMENT_NAMESPACES, |w| {
        w.element("w:body", &[], |w| {
            let mut tail = blocks::Tail::default();
            state.blocks(w, &doc.content, blocks::Context::default(), &mut tail)?;
            if !tail.written {
                w.empty("w:p", &[]);
            }
            w.element("w:sectPr", &[], |w| {
                w.empty("w:pgSz", &PAGE_SIZE);
                w.empty("w:pgMar", &PAGE_MARGINS);
            });
            Ok(())
        })
    })?;
    let State {
        mut package,
        numbering,
        pictures,
        internal_links,
        ..
    } = state;
    package.add_part(DOCUMENT_PART, MAIN_TYPE, body)?;
    package.add_part(STYLES_PART, STYLES_TYPE, styles::part()?)?;
    if !numbering.is_empty() {
        package.relate(
            Some(DOCUMENT_PART),
            &relationship::kind("numbering"),
            NUMBERING_PART,
        )?;
        package.add_part(NUMBERING_PART, NUMBERING_TYPE, numbering.part()?)?;
    }
    let images = pictures.missing();
    pictures.add_parts(&mut package)?;
    let dropped = [("images", images), ("internalLinks", internal_links)]
        .into_iter()
        .filter(|(_, count)| *count > 0)
        .map(|(feature, count)| Dropped::new(feature, u64::from(count)))
        .collect();
    Ok(Written {
        bytes: package.write(max_bytes)?,
        dropped,
    })
}

fn attr_str<'a>(node: &'a PmNode, name: &str) -> Option<&'a str> {
    node.attrs.get(name).and_then(Value::as_str)
}

fn attr_int(node: &PmNode, name: &str) -> Option<i64> {
    node.attrs.get(name).and_then(Value::as_i64)
}

/// Text as XML 1.0 can hold it: a character it forbids becomes a space.
fn clean(text: &str) -> String {
    text.chars()
        .map(|ch| if is_xml_char(ch) { ch } else { ' ' })
        .collect()
}

/// `<name w:val="value"/>`.
fn val(w: &mut XmlWriter, name: &'static str, value: &str) {
    w.empty(name, &[("w:val", value)]);
}
