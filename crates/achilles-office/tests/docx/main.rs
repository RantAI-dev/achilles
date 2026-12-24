//! `achilles_office::docx`: golden XML per mapping rule of the writer and the package it makes, and
//! what the reader makes of files written here by hand.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

mod read_defects;
mod read_limits;
mod read_lists;
mod read_round_trip;
mod read_support;
mod read_text;
mod write_blocks;
mod write_order;
mod write_package;
mod write_picture;
mod write_table;
mod write_text;

use std::collections::BTreeMap;

use achilles_doc_codec::{PmNode, validate_doc};
use achilles_office::docx::{Picture, Written, write_docx};
use achilles_office::{OfficeFormat, extract_safe_entries};
use serde_json::{Value, json};

const MAX: u64 = 10 * 1024 * 1024;

/// A document of these blocks, which the schema accepts.
fn doc(blocks: Value) -> PmNode {
    let doc = unchecked(blocks);
    assert_eq!(validate_doc(&doc), Ok(()));
    doc
}

fn unchecked(blocks: Value) -> PmNode {
    serde_json::from_value(json!({ "type": "doc", "content": blocks })).unwrap()
}

fn write(doc: &PmNode) -> Written {
    write_docx(doc, BTreeMap::new(), MAX).unwrap()
}

fn write_with(doc: &PmNode, pictures: BTreeMap<String, Picture>) -> Written {
    write_docx(doc, pictures, MAX).unwrap()
}

fn parts(bytes: &[u8]) -> BTreeMap<String, Vec<u8>> {
    extract_safe_entries(bytes, OfficeFormat::Docx)
        .unwrap()
        .into_iter()
        .map(|entry| (entry.name, entry.data))
        .collect()
}

fn part(written: &Written, name: &str) -> String {
    String::from_utf8(parts(&written.bytes).remove(name).unwrap()).unwrap()
}

/// What `w:body` holds before the section properties.
fn body_of(written: &Written) -> String {
    let xml = part(written, "word/document.xml");
    let (_, body) = xml.split_once("<w:body>").unwrap();
    let (body, _) = body.split_once("<w:sectPr>").unwrap();
    body.to_owned()
}

fn body(blocks: Value) -> String {
    body_of(&write(&doc(blocks)))
}

fn text(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

fn marked(text: &str, marks: &[&str]) -> Value {
    let marks: Vec<Value> = marks.iter().map(|kind| json!({ "type": kind })).collect();
    json!({ "type": "text", "text": text, "marks": marks })
}

fn linked(text: &str, href: &str) -> Value {
    json!({ "type": "text", "text": text,
            "marks": [{ "type": "link", "attrs": { "href": href } }] })
}

fn para(content: &str) -> Value {
    json!({ "type": "paragraph", "content": [text(content)] })
}

fn node(kind: &str, content: Value) -> Value {
    json!({ "type": kind, "content": content })
}

/// The XML of a paragraph holding one plain run.
fn p(content: &str) -> String {
    format!("<w:p><w:r><w:t>{content}</w:t></w:r></w:p>")
}

/// The XML of a paragraph with properties and one plain run.
fn pp(properties: &str, content: &str) -> String {
    format!("<w:p><w:pPr>{properties}</w:pPr><w:r><w:t>{content}</w:t></w:r></w:p>")
}

const SEPARATOR: &str = "<w:p><w:pPr><w:pStyle w:val=\"BlockSeparator\"/></w:pPr></w:p>";
