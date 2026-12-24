//! What the writer writes reads back as the document it was.

use achilles_doc_codec::normalize_doc;
use achilles_office::docx::read_docx;
use serde_json::{Value, json};

use super::read_support::*;
use super::*;

/// The blocks come back as they were, with nothing left out.
fn round_trips(blocks: Value) {
    let mut before = doc(blocks);
    normalize_doc(&mut before);
    let imported = read_docx(&write(&before).bytes).unwrap();
    assert_eq!(imported.dropped, []);
    assert_eq!(slim(&imported.doc), slim(&before));
}

fn heading(level: u32, content: Value) -> Value {
    json!({ "type": "heading", "attrs": { "level": level }, "content": content })
}

#[test]
fn text_blocks_come_back() {
    let headings = (1..=6).map(|level| heading(level, json!([text("title")])));
    let mut blocks: Vec<Value> = headings.collect();
    blocks.extend([
        jp("plain  with blanks "),
        json!({ "type": "paragraph" }),
        node(
            "paragraph",
            json!([text("one\ttab"), { "type": "hardBreak" }, text("next")]),
        ),
        json!({ "type": "horizontalRule" }),
        node("codeBlock", json!([text("fn main() {\n\n\tcall();\n}")])),
        json!({ "type": "codeBlock" }),
        node("codeBlock", json!([text("second block")])),
        node("blockquote", json!([jp("first"), jp("second")])),
        node("blockquote", json!([jp("another quote")])),
    ]);
    round_trips(json!(blocks));
}

#[test]
fn marks_come_back() {
    let linked = |content: &str, extra: &[&str]| {
        let mut marks = vec![json!({ "type": "link",
            "attrs": { "href": "https://example.com/a?b=1&c=2", "title": "Home" } })];
        marks.extend(extra.iter().map(|kind| json!({ "type": kind })));
        json!({ "type": "text", "text": content, "marks": marks })
    };
    round_trips(json!([node(
        "paragraph",
        json!([
            marked("bold", &["bold"]),
            marked("italic", &["italic"]),
            marked("strike", &["strike"]),
            marked("underline", &["underline"]),
            marked("all", &["bold", "italic", "strike", "underline"]),
            marked("code", &["code"]),
            linked("plain link ", &[]),
            linked("lined link", &["underline", "bold"]),
            text(" after"),
        ])
    )]));
    round_trips(json!([
        heading(2, json!([marked("bold in a heading", &["bold", "italic"])])),
        node(
            "blockquote",
            json!([node(
                "paragraph",
                json!([marked("in a quote", &["italic"])])
            )])
        ),
    ]));
}

#[test]
fn lists_come_back() {
    let bullet = |items: Value| node("bulletList", items);
    let ordered = |start: u32, kind: Value, items: Value| json!({ "type": "orderedList", "attrs": { "start": start, "type": kind }, "content": items });
    let task = |checked: bool, content: &str| json!({ "type": "taskItem", "attrs": { "checked": checked }, "content": [jp(content)] });
    let mut blocks = vec![
        bullet(json!([jitem(json!([jp("a")])), jitem(json!([jp("b")]))])),
        // A list beside it stays its own list.
        bullet(json!([jitem(json!([jp("c")]))])),
        ordered(
            3,
            Value::Null,
            json!([jitem(json!([jp("three")])), jitem(json!([jp("four")]))]),
        ),
        node(
            "taskList",
            json!([task(false, "open"), task(true, "done"), task(false, "open")]),
        ),
    ];
    for kind in ["a", "A", "i", "I"] {
        blocks.push(ordered(1, json!(kind), json!([jitem(json!([jp(kind)]))])));
    }
    round_trips(json!(blocks));
    // Items with further blocks, and lists inside lists.
    let inner = ordered(1, Value::Null, json!([jitem(json!([jp("inner")]))]));
    let item = jitem(json!([
        jp("first"),
        jp("further paragraph"),
        node("codeBlock", json!([text("code")])),
        node("blockquote", json!([jp("quoted in an item")])),
        inner,
        jp("after the inner list"),
    ]));
    round_trips(json!([
        ordered(1, Value::Null, json!([item, jitem(json!([jp("second")]))])),
        node("blockquote", json!([jp("a quote after a list")])),
        jp("a paragraph after it all"),
    ]));
    let mut deep = jitem(json!([jp("9")]));
    for level in (1..9).rev() {
        deep = jitem(json!([jp(&level.to_string()), bullet(json!([deep]))]));
    }
    round_trips(json!([bullet(json!([deep]))]));
}

#[test]
fn a_mention_comes_back_as_its_label() {
    let mention = json!({ "type": "mention",
        "attrs": { "id": "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90", "label": "Dina" } });
    let written = write(&doc(json!([node("paragraph", json!([mention]))])));
    let imported = read_docx(&written.bytes).unwrap();
    assert_eq!(slim(&imported.doc), json!([jp("@Dina")]));
}
