#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A text body: paragraphs, their attributes, and in them text, marks and two inline elements.

mod support;

use serde_json::{Value, json};
use support::encoder::{BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use support::{CLIENT, Roots, any, base, body_at, id_of, map_at, paragraph, run_of};
use yrs::types::Attrs;
use yrs::{
    Text, Transact, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlFragmentRef, XmlTextPrelim,
};

type Change = fn(&mut TransactionMut<'_>, &Roots);
/// One text body of the stored deck.
type Body = fn(&TransactionMut<'_>, &Roots) -> XmlFragmentRef;

fn first_of(txn: &TransactionMut<'_>, roots: &Roots) -> XmlElementRef {
    paragraph(txn, &roots.body(txn, "e1"), 0)
}

#[test]
fn a_body_holds_paragraphs_only() {
    let base = base();
    let bodies: [(&str, Body); 3] = [
        ("a text", |txn, roots| roots.body(txn, "e1")),
        ("the notes", |txn, roots| {
            body_at(txn, &roots.page(txn, "s1"), "notes")
        }),
        ("a cell", |txn, roots| {
            body_at(
                txn,
                &map_at(txn, &roots.table(txn, "cells"), "r1:c1:n1"),
                "body",
            )
        }),
    ];
    for (case, body) in bodies {
        let element = |name: &'static str| {
            base.edit(|txn, roots| {
                body(txn, roots).push_back(txn, XmlElementPrelim::empty(name));
            })
        };
        base.refused(&element("heading"), &format!("{case}: a heading"));
        base.refused(&element("hardBreak"), &format!("{case}: a bare hard break"));
        base.accepted(&element("paragraph"), &format!("{case}: a paragraph"));
        let text = base.edit(|txn, roots| {
            body(txn, roots).push_back(txn, XmlTextPrelim::new("x"));
        });
        base.refused(&text, &format!("{case}: text outside a paragraph"));
    }
}

#[test]
fn a_paragraph_holds_text_hard_breaks_and_slide_numbers() {
    let base = base();
    let child = |name: &'static str| {
        base.edit(|txn, roots| {
            first_of(txn, roots).push_back(txn, XmlElementPrelim::empty(name));
        })
    };
    base.accepted(&child("hardBreak"), "a hard break");
    base.accepted(&child("slideNumber"), "a slide number");
    base.refused(&child("image"), "an image");
    base.refused(&child("paragraph"), "a paragraph in a paragraph");
    let run = base.edit(|txn, roots| {
        first_of(txn, roots).push_back(txn, XmlTextPrelim::new("x"));
    });
    base.accepted(&run, "a run of text");
}

#[test]
fn an_inline_element_holds_nothing() {
    let base = base();
    let inside = |change: fn(&mut TransactionMut<'_>, &XmlElementRef)| {
        base.edit(|txn, roots| {
            let element = first_of(txn, roots).push_back(txn, XmlElementPrelim::empty("hardBreak"));
            change(txn, &element);
        })
    };
    base.accepted(&inside(|_, _| {}), "an empty one");
    let attribute = inside(|txn, element| {
        element.insert_attribute(txn, "align", "left");
    });
    base.refused(&attribute, "an attribute");
    let text = inside(|txn, element| {
        element.push_back(txn, XmlTextPrelim::new("x"));
    });
    base.refused(&text, "a run of text");
    let element = inside(|txn, element| {
        element.push_back(txn, XmlElementPrelim::empty("slideNumber"));
    });
    base.refused(&element, "an element");
}

#[test]
fn a_paragraph_has_the_attributes_of_the_page_and_no_other() {
    let base = base();
    let write = |name: &'static str, value: &Value| {
        base.edit(|txn, roots| {
            first_of(txn, roots).insert_attribute(txn, name, any(value));
        })
    };
    for (name, bad, good) in [
        ("align", json!("middle"), json!("justify")),
        ("level", json!(9), json!(8)),
        ("list", json!("dash"), json!("number")),
        ("bullet", json!("abcde"), json!("abcd")),
        ("numbering", json!("1"), json!("i.")),
        ("start", json!(0), json!(1)),
        ("indent", json!(-1), json!(0)),
        ("hanging", json!(51_206_401), json!(51_206_400)),
        ("lineSpacing", json!(9_999), json!(10_000)),
        ("spaceBefore", json!(158_401), json!(158_400)),
        ("spaceAfter", json!(1.5), json!(1)),
    ] {
        base.refused(&write(name, &bad), &format!("{name} {bad}"));
        base.accepted(&write(name, &good), &format!("{name} {good}"));
    }
    base.refused(&write("color", &json!("red")), "an attribute of no name");
    base.accepted(&write("align", &json!(null)), "null is no alignment");
    let shared = base.edit(|txn, roots| {
        first_of(txn, roots).insert_attribute(txn, "align", yrs::MapPrelim::default());
    });
    base.refused(&shared, "a Map as an attribute");
    let run = base.edit(|txn, roots| {
        let run = run_of(txn, &first_of(txn, roots));
        run.insert_attribute(txn, "align", "left");
    });
    base.refused(&run, "an attribute of a run of text");
}

#[test]
fn a_mark_has_its_rule() {
    let base = base();
    let mark = |key: &'static str, value: &Value| {
        base.edit(|txn, roots| {
            let run = run_of(txn, &first_of(txn, roots));
            run.format(txn, 0, 3, Attrs::from([(key.into(), any(value))]));
        })
    };
    for (key, bad, good) in [
        ("bold", json!(true), json!({})),
        ("italic", json!({"off": 1}), json!({"off": true})),
        ("underline", json!({"on": true}), json!({"off": false})),
        ("strike", json!("yes"), json!({})),
        (
            "link",
            json!({"href": "javascript:x"}),
            json!({"href": "https://example.com"}),
        ),
        (
            "color",
            json!({"value": "red"}),
            json!({"value": {"c": "accent1"}}),
        ),
        ("size", json!({"value": 99}), json!({"value": 100})),
        ("font", json!({"value": ""}), json!({"value": "Inter"})),
    ] {
        base.refused(&mark(key, &bad), &format!("{key} {bad}"));
        base.accepted(&mark(key, &good), &format!("{key} {good}"));
    }
    base.refused(&mark("blink", &json!({})), "a mark of no name");
}

#[test]
fn nothing_else_is_in_a_text() {
    let base = base();
    let embed = base.edit(|txn, roots| {
        let run = run_of(txn, &first_of(txn, roots));
        run.insert_embed(txn, 1, "picture");
    });
    base.refused(&embed, "an embed");
    let shared = base.edit(|txn, roots| {
        let run = run_of(txn, &first_of(txn, roots));
        run.insert_embed(txn, 1, yrs::MapPrelim::default());
    });
    base.refused(&shared, "a Map in a text");
    let typed = base.edit(|txn, roots| {
        run_of(txn, &first_of(txn, roots)).insert(txn, 5, " world");
    });
    base.accepted(&typed, "typed text");
}

/// The id of the first paragraph of `e1`.
fn paragraph_id() -> (u64, u32) {
    let client = base().client();
    let txn = client.doc.transact();
    let body = client.roots.body(&txn, "e1");
    id_of(&paragraph(&txn, &body, 0))
}

/// Plain Yjs text belongs in a run, not among the children of a paragraph.
#[test]
fn text_stands_in_a_run_only() {
    let base = base();
    let under = paragraph_id();
    let block = |content| {
        let blocks = vec![RawBlock::item(BlockSpec::child(under, content))];
        UpdateSpec::one_client(CLIENT, 0, blocks).encode()
    };
    base.refused(&block(ContentSpec::Text("x".into())), "bare text");
    base.refused(&block(ContentSpec::Doc), "a subdocument");
    base.refused(&block(ContentSpec::Binary(vec![1])), "bytes");
    base.refused(&block(ContentSpec::Embed("1".into())), "an embed");
    base.accepted(&block(ContentSpec::TypeXmlText), "an empty run");
}

/// A line break inside a list, as W10 writes it.
#[test]
fn a_new_paragraph_takes_the_attributes_before_it() {
    let base = base();
    let split: Change = |txn, roots| {
        let body = roots.body(txn, "e1");
        let first = paragraph(txn, &body, 0);
        first.insert_attribute(txn, "list", "bullet");
        let next = body.insert(txn, 1, XmlElementPrelim::empty("paragraph"));
        next.insert_attribute(txn, "list", "bullet");
        next.push_back(txn, XmlTextPrelim::new("second"));
    };
    base.accepted(&base.edit(split), "a line break in a list");
}
