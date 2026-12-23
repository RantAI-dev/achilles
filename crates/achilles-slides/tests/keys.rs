#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Which key stands on which page type, element kind, row and cell: the tables of docs/slides.md.

mod support;

use serde_json::{Value, json};
use support::{Put, any, base, colors, element_entries, make, page_entries, val, with};
use yrs::Map;

/// The pages, the elements of each kind, a row and a cell of the stored deck.
const THINGS: [&str; 10] = [
    "m1", "l1", "s1", "e1", "sh1", "ln1", "p1", "t1", "row", "cell",
];
const PAGES: &[&str] = &["m1", "l1", "s1"];
const ELEMENTS: &[&str] = &["e1", "sh1", "ln1", "p1", "t1"];
const NAMED: &[&str] = &["m1", "l1", "s1", "e1", "sh1", "ln1", "p1", "t1"];
const ORDERED: &[&str] = &["m1", "l1", "s1", "e1", "sh1", "ln1", "p1", "t1", "row"];
const TURNS: &[&str] = &["e1", "sh1", "ln1", "p1"];
const WORDS: &[&str] = &["e1", "sh1"];

#[test]
fn a_key_stands_only_where_the_page_puts_it() {
    let base = base();
    let fonts = json!({"major": "Inter", "minor": "Inter"});
    let none = json!({"type": "none"});
    let levels = json!([{"bold": true}]);
    let cases: Vec<(&str, Value, &[&str])> = vec![
        ("pos", json!("b"), ORDERED),
        ("deleted", json!(true), ORDERED),
        ("name", json!("A"), NAMED),
        ("parent", json!("l9"), &["l1", "s1"]),
        ("hidden", json!(true), &["s1"]),
        ("hideParent", json!(true), &["l1", "s1"]),
        ("bg", none.clone(), PAGES),
        ("transition", json!({"type": "fade"}), &["s1"]),
        ("colors", colors(), &["m1"]),
        ("colorMap", json!({"bg1": "lt1"}), PAGES),
        ("fonts", fonts, &["m1"]),
        ("titleStyle", levels.clone(), &["m1"]),
        ("bodyStyle", levels.clone(), &["m1"]),
        ("otherStyle", levels.clone(), &["m1"]),
        ("frame", json!([0, 0, 1, 1]), ELEMENTS),
        ("group", json!("g1"), ELEMENTS),
        ("alt", json!("A"), ELEMENTS),
        ("rot", json!(5), TURNS),
        ("flip", json!("h"), TURNS),
        ("link", json!({"page": "s9"}), &["e1", "sh1", "p1"]),
        ("fill", none.clone(), &["e1", "sh1", "t1", "cell"]),
        ("stroke", none.clone(), TURNS),
        ("geom", json!("ellipse"), &["sh1", "p1"]),
        ("geom", json!("straight"), &["ln1"]),
        ("adjust", json!([5]), &["sh1", "ln1", "p1"]),
        ("ends", json!(["none", "arrow"]), &["ln1"]),
        ("image", json!("img1"), &["p1"]),
        ("crop", json!([0, 0, 0, 0]), &["p1"]),
        ("alpha", json!(1), &["p1"]),
        ("inset", json!([0, 0, 0, 0]), &["e1", "sh1", "cell"]),
        ("vAlign", json!("middle"), &["e1", "sh1", "cell"]),
        ("fit", json!("grow"), WORDS),
        ("levels", levels, WORDS),
        ("headerRow", json!(true), &["t1"]),
        ("size", json!(5), &["row"]),
        ("spanTo", json!(["r2", "c1"]), &["cell"]),
        ("borderTop", none.clone(), &["cell"]),
        ("borderRight", none.clone(), &["cell"]),
        ("borderBottom", none.clone(), &["cell"]),
        ("borderLeft", none, &["cell"]),
    ];
    for (key, value, on) in cases {
        for thing in THINGS {
            let update = base.edit(|txn, roots| {
                roots.thing(txn, thing).insert(txn, key, any(&value));
            });
            let case = format!("{key} {value} on {thing}");
            if on.contains(&thing) {
                base.accepted(&update, &case);
            } else {
                base.refused(&update, &case);
            }
        }
    }
}

/// A nested type and `ph` come only with a new thing, so they are tried on one.
#[test]
fn a_nested_type_and_ph_stand_only_where_the_page_puts_them() {
    let base = base();
    let element = |kind: &str, key: &'static str, put: Put| {
        base.edit(|txn, roots| {
            let entries = with(element_entries(kind, false), key, put);
            make(txn, &roots.elements(txn, "s1"), "n1", entries);
        })
    };
    for (kind, key, put) in [
        ("line", "body", Put::Body),
        ("image", "body", Put::Body),
        ("table", "body", Put::Body),
        ("text", "rows", Put::Map),
        ("shape", "cols", Put::Map),
        ("image", "cells", Put::Map),
        ("line", "ph", val(json!(["body", 1]))),
        ("text", "ph", val(json!(["chart", 1]))),
        ("text", "ph", val(json!(["body", -1]))),
        ("text", "ph", val(json!(["body"]))),
    ] {
        let case = format!("{key} {put:?} on a {kind}");
        base.refused(&element(kind, key, put), &case);
    }
    for page_type in ["layout", "master"] {
        let update = base.edit(|txn, roots| {
            let entries = with(page_entries(page_type), "notes", Put::Body);
            make(txn, &roots.pages, "n1", entries);
        });
        base.refused(&update, &format!("notes on a {page_type}"));
    }
}
