#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What stands at a key: the handler asks the codec, over the bytes of the update.

mod support;

use serde_json::{Value, json};
use support::encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use support::{CLIENT, any, base, colors, id_of, map_at};
use yrs::{Any, Map, Transact};

/// The key, a value its rule refuses, and the nearest value it takes.
type Case = (&'static str, Value, Value);

fn each(of: &'static str, cases: &[Case]) {
    let base = base();
    for (key, bad, good) in cases {
        let write = |value: &Value| {
            base.edit(|txn, roots| {
                let map = match of {
                    "settings" => roots.settings.clone(),
                    "row" => map_at(txn, &roots.table(txn, "rows"), "r1"),
                    "cell" => map_at(txn, &roots.table(txn, "cells"), "r1:c1:n1"),
                    "s1" | "l1" | "m1" => roots.page(txn, of),
                    element => roots.element(txn, "s1", element),
                };
                map.insert(txn, *key, any(value));
            })
        };
        base.refused(&write(bad), &format!("{of} {key} {bad}"));
        base.accepted(&write(good), &format!("{of} {key} {good}"));
    }
}

#[test]
fn the_values_of_a_page() {
    let mut fewer = colors();
    fewer.as_object_mut().unwrap().remove("lt1");
    each(
        "m1",
        &[
            ("pos", json!("a0"), json!("a1")),
            ("colors", fewer, colors()),
            (
                "fonts",
                json!({"major": "+major", "minor": "Inter"}),
                json!({"major": "Inter", "minor": "Inter"}),
            ),
            ("titleStyle", json!([]), json!([{"size": 100}])),
            ("colorMap", json!({"bg1": "none"}), json!({"bg1": "lt1"})),
        ],
    );
    each(
        "s1",
        &[
            ("parent", json!("a b"), json!("l9")),
            ("deleted", json!(false), json!(true)),
            ("name", json!("a\u{7}"), json!("a")),
            ("name", json!(null), json!("a")),
            ("bg", json!({"type": "solid"}), json!({"type": "none"})),
            (
                "transition",
                json!({"type": "spin"}),
                json!({"type": "fade"}),
            ),
        ],
    );
}

#[test]
fn the_values_of_an_element() {
    each(
        "e1",
        &[
            ("pos", json!(""), json!("a")),
            ("frame", json!([0, 0, 1]), json!([0, 0, 1, 1])),
            ("frame", json!([0, 0, -1, 1]), json!([-1, 0, 0, 1])),
            ("frame", json!([0, 0, 1.5, 1]), json!([0, 0, 2.0, 1])),
            ("rot", json!(21_600_000), json!(21_599_999)),
            ("flip", json!("x"), json!("hv")),
            ("group", json!("a b"), json!("g1")),
            ("alt", json!("a".repeat(1025)), json!("a".repeat(1024))),
            (
                "link",
                json!({"href": "javascript:x"}),
                json!({"page": "s9"}),
            ),
            ("stroke", json!({"type": "solid"}), json!({"type": "none"})),
            ("inset", json!([0, 0, 0]), json!([0, 0, 0, 0])),
            ("vAlign", json!("center"), json!("middle")),
            ("fit", json!("shrink"), json!("grow")),
            ("levels", json!([{"level": 1}]), json!([{"bold": true}])),
        ],
    );
    each("sh1", &[("geom", json!("straight"), json!("ellipse"))]);
    each("ln1", &[("geom", json!("rect"), json!("straight"))]);
    each(
        "ln1",
        &[("ends", json!(["none"]), json!(["none", "arrow"]))],
    );
    each("sh1", &[("adjust", json!([]), json!([5]))]);
    each(
        "p1",
        &[
            ("alpha", json!(100_001), json!(100_000)),
            (
                "crop",
                json!([50_000, 0, 50_000, 0]),
                json!([50_000, 0, 49_999, 0]),
            ),
            ("image", json!(1), json!("img9")),
        ],
    );
    each("t1", &[("headerRow", json!("yes"), json!(true))]);
}

#[test]
fn the_values_of_a_row_a_cell_and_the_settings() {
    each("row", &[("size", json!(0), json!(1))]);
    each(
        "cell",
        &[
            ("spanTo", json!(["r2"]), json!(["r2", "c1"])),
            ("borderTop", json!("none"), json!({"type": "none"})),
        ],
    );
    each(
        "settings",
        &[("size", json!([914_399, 914_400]), json!([914_400, 914_400]))],
    );
}

/// The elements map and the element `e1` of the stored deck, by id.
fn ids() -> ((u64, u32), (u64, u32)) {
    let client = base().client();
    let txn = client.doc.transact();
    (
        id_of(&client.roots.elements(&txn, "s1")),
        id_of(&client.roots.element(&txn, "s1", "e1")),
    )
}

/// One new key on `e1`, written as the encoder spells it.
fn raw(key: &str, content: ContentSpec, deleted: u32) -> Vec<u8> {
    let (_, element) = ids();
    let block = BlockSpec::child(element, content).with_parent_sub(key);
    let mut update = UpdateSpec::one_client(CLIENT, 0, vec![RawBlock::item(block)]);
    if deleted > 0 {
        update = update.with_deletes(vec![(CLIENT, vec![(0, deleted)])]);
    }
    update.encode()
}

fn one(value: AnySpec) -> ContentSpec {
    ContentSpec::Any(vec![value])
}

fn text(value: &str) -> AnySpec {
    AnySpec::Text(value.to_owned())
}

/// A map with a key written twice has no one reading, so the rule sees both and refuses.
#[test]
fn a_repeated_key_in_a_value_is_refused() {
    let base = base();
    let fill = |entries: &[&str]| {
        let entries = entries.iter().map(|key| ((*key).to_owned(), text("none")));
        raw("fill", one(AnySpec::Map(entries.collect())), 0)
    };
    base.refused(&fill(&["type", "type"]), "type twice");
    base.accepted(&fill(&["type"]), "type once");
}

#[test]
fn no_value_holds_a_buffer_or_a_bigint() {
    let base = base();
    let rot = |value: AnySpec| raw("rot", one(value), 0);
    base.refused(&rot(AnySpec::BigInt(5)), "a BigInt");
    base.accepted(&rot(AnySpec::Int(5)), "a number");
    let alt = |value: AnySpec| raw("alt", one(value), 0);
    base.refused(&alt(AnySpec::Buffer(vec![65])), "a buffer");
    base.refused(&alt(AnySpec::Undefined), "undefined");
    base.accepted(&alt(text("A")), "a text");
    let frame = |last: AnySpec| {
        let items = vec![AnySpec::Int(0), AnySpec::Int(0), AnySpec::Int(1), last];
        raw("frame", one(AnySpec::Array(items)), 0)
    };
    base.refused(&frame(AnySpec::BigInt(1)), "a BigInt in a list");
    base.accepted(&frame(AnySpec::Int(1)), "a number in a list");
}

/// A live item of two values would keep the first after the key is removed.
#[test]
fn a_key_takes_one_value() {
    let base = base();
    let two = || ContentSpec::Any(vec![text("a"), text("b")]);
    base.refused(&raw("name", two(), 0), "two live values");
    base.accepted(&raw("name", one(text("a")), 0), "one value");
    base.accepted(&raw("name", two(), 2), "two values, both deleted");
}

#[test]
fn an_undefined_or_null_value_is_no_value() {
    let base = base();
    for value in [Any::Null, Any::Undefined] {
        let update = base.edit(|txn, roots| {
            roots.element(txn, "s1", "e1").insert(txn, "name", value);
        });
        base.refused(&update, "no name");
    }
}
