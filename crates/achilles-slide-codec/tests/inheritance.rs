#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! R5: every text property through the mark or the paragraph, the element, its layout and master
//! counterparts, the master's style and the default, one step taken away at a time.

mod shared;

use achilles_slide_codec::color::ColorBase;
use achilles_slide_codec::deck::{Content, Deck, Paragraph, Run, Source, Sourced, TextStyle};
use serde_json::{Map, Value, json};
use shared::parts::raw;
use shared::value;

/// The nearest step of the chain first.
const SOURCES: [Source; 6] = [
    Source::Own,
    Source::Own,
    Source::Layout,
    Source::Master,
    Source::Master,
    Source::Default,
];

/// A property: its key, whether a mark sets it (else a paragraph attribute does), the value of
/// each of the five places that can set it, and the default.
struct Property {
    key: &'static str,
    by_mark: bool,
    values: [Value; 5],
    default: Value,
}

fn properties() -> Vec<Property> {
    let property = |key, by_mark, values: Value, default| Property {
        key,
        by_mark,
        values: serde_json::from_value(values).unwrap(),
        default,
    };
    let color = |hex| json!({"c": hex});
    let toggle = |key| {
        property(
            key,
            true,
            json!([true, false, true, false, true]),
            json!(false),
        )
    };
    vec![
        property(
            "size",
            true,
            json!([5000, 4000, 3000, 2000, 1500]),
            json!(1800),
        ),
        property(
            "font",
            true,
            json!(["A", "B", "C", "D", "E"]),
            json!("+minor"),
        ),
        property(
            "color",
            true,
            json!([
                color("#000001"),
                color("#000002"),
                color("#000003"),
                color("#000004"),
                color("#000005")
            ]),
            color("tx1"),
        ),
        toggle("bold"),
        toggle("italic"),
        toggle("underline"),
        toggle("strike"),
        property(
            "align",
            false,
            json!(["right", "center", "justify", "right", "center"]),
            json!("left"),
        ),
        property(
            "list",
            false,
            json!(["number", "bullet", "number", "bullet", "number"]),
            json!("none"),
        ),
        property(
            "bullet",
            false,
            json!(["a", "b", "c", "d", "e"]),
            json!("•"),
        ),
        property(
            "numbering",
            false,
            json!(["1)", "a.", "a)", "A.", "A)"]),
            json!("1."),
        ),
        property("indent", false, json!([1, 2, 3, 4, 5]), json!(0)),
        property("hanging", false, json!([11, 12, 13, 14, 15]), json!(0)),
        property(
            "lineSpacing",
            false,
            json!([10001, 10002, 10003, 10004, 10005]),
            json!(100_000),
        ),
        property("spaceBefore", false, json!([21, 22, 23, 24, 25]), json!(0)),
        property("spaceAfter", false, json!([31, 32, 33, 34, 35]), json!(0)),
    ]
}

fn show<T: std::fmt::Display>(sourced: &Sourced<T>) -> (String, Source) {
    (sourced.value.to_string(), sourced.from)
}

/// A property of the first run or, for a paragraph property, of its paragraph.
fn read(key: &str, paragraph: &Paragraph, style: &TextStyle) -> (String, Source) {
    let layout = &paragraph.layout;
    match key {
        "size" => show(&style.size),
        "font" => show(&style.font),
        "color" => match &style.color.value.base {
            ColorBase::Rgb(hex) => (hex.clone(), style.color.from),
            ColorBase::Theme(name) => ((*name).to_owned(), style.color.from),
        },
        "bold" => show(&style.bold),
        "italic" => show(&style.italic),
        "underline" => show(&style.underline),
        "strike" => show(&style.strike),
        "align" => show(&layout.align),
        "list" => show(&layout.list),
        "bullet" => show(&layout.bullet),
        "numbering" => show(&layout.numbering),
        "indent" => show(&layout.indent),
        "hanging" => show(&layout.hanging),
        "lineSpacing" => show(&layout.line_spacing),
        "spaceBefore" => show(&layout.space_before),
        "spaceAfter" => show(&layout.space_after),
        _ => panic!("no property {key}"),
    }
}

fn written(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Object(color) => color["c"].as_str().unwrap().to_owned(),
        other => other.to_string(),
    }
}

/// One paragraph of one run, with the property set by each place from `first` on.
fn paragraph(property: &Property, first: usize) -> Value {
    let (mut marks, mut attrs) = (Map::new(), Map::new());
    if first == 0 {
        let value = property.values[0].clone();
        match property.key {
            "bold" | "italic" | "underline" | "strike" => {
                marks.insert(
                    property.key.into(),
                    json!({"off": !value.as_bool().unwrap()}),
                );
            }
            _ if property.by_mark => {
                marks.insert(property.key.into(), json!({"value": value}));
            }
            _ => {
                attrs.insert(property.key.into(), value);
            }
        }
    }
    json!({"name": "paragraph", "attrs": attrs, "content": [{"text": "x", "marks": marks}]})
}

/// The level styles of the place at `step`, which set the property or nothing.
fn styles(property: &Property, step: usize, first: usize) -> Value {
    let mut style = Map::new();
    if first <= step {
        style.insert(property.key.into(), property.values[step].clone());
    }
    json!([style])
}

/// A slide with a placeholder of `role`, its counterparts and the three styles of the master; only
/// the style of the role's family sets the property.
fn placed(property: &Property, first: usize, role: Option<&str>) -> Deck {
    let style = match role {
        Some("title") => "titleStyle",
        Some("body") => "bodyStyle",
        _ => "otherStyle",
    };
    let other = json!([{property.key: property.values[0].clone()}]);
    let mut master = json!({"type": "master", "pos": "V", "titleStyle": other, "bodyStyle": other,
        "otherStyle": other, "elements": {}});
    master[style] = styles(property, 4, first);
    let mut element = |step: usize| {
        let mut element = json!({"kind": "text", "pos": "V", "body": [],
            "levels": styles(property, step, first)});
        if let Some(role) = role {
            element["ph"] = json!([role, 1]);
        }
        element
    };
    if role.is_some() {
        master["elements"]["mp"] = element(3);
    }
    let mut layout = json!({"type": "layout", "pos": "V", "parent": "m", "elements": {}});
    if role.is_some() {
        layout["elements"]["lp"] = element(2);
    }
    let mut own = element(1);
    own["body"] = json!([paragraph(property, first)]);
    let parts = value(&json!({"pages": {
        "m": master,
        "l": layout,
        "s": {"type": "slide", "pos": "V", "parent": "l", "elements": {"sp": own}},
    }}));
    let deck = raw(&parts).assemble();
    assert_eq!(deck.skipped, 0, "{}", property.key);
    deck
}

fn body(deck: &Deck) -> &[Paragraph] {
    match &deck.slides[0].page.elements[0].content {
        Content::Text(body) => body,
        other => panic!("not text: {other:?}"),
    }
}

fn expect(property: &Property, first: usize, paragraph: &Paragraph, run: &Run, step: usize) {
    let wanted = property.values.get(step).unwrap_or(&property.default);
    let style = if property.by_mark {
        &run.style
    } else {
        &paragraph.style
    };
    assert_eq!(
        read(property.key, paragraph, style),
        (written(wanted), SOURCES[step]),
        "{} from step {first}",
        property.key
    );
}

#[test]
fn a_placeholder_takes_each_property_from_the_nearest_place_that_sets_it() {
    for property in properties() {
        for first in 0..=5 {
            for role in ["title", "body"] {
                let deck = placed(&property, first, Some(role));
                let paragraph = &body(&deck)[0];
                expect(&property, first, paragraph, &paragraph.runs[0], first);
            }
        }
    }
}

#[test]
fn an_element_without_ph_has_no_counterpart_and_takes_other_style() {
    for property in properties() {
        for first in 0..=5 {
            let deck = placed(&property, first, None);
            let paragraph = &body(&deck)[0];
            // Without a counterpart the layout and master steps are not there.
            let step = if (2..4).contains(&first) { 4 } else { first };
            expect(&property, first, paragraph, &paragraph.runs[0], step);
        }
    }
}

/// A table with one cell and a slide's notes, both with the same paragraph.
fn table_and_notes(property: &Property, first: usize) -> Deck {
    let text = json!([paragraph(property, first)]);
    let parts = value(&json!({"pages": {
        "m": {"type": "master", "pos": "V", "otherStyle": styles(property, 4, first),
            "bodyStyle": [{property.key: property.values[0].clone()}], "elements": {}},
        "l": {"type": "layout", "pos": "V", "parent": "m", "elements": {
            "lp": {"kind": "text", "pos": "V", "ph": ["object", 1], "body": [],
                "levels": [{property.key: property.values[2].clone()}]}}},
        "s": {"type": "slide", "pos": "V", "parent": "l", "notes": text, "elements": {
            "t": {"kind": "table", "pos": "V", "ph": ["object", 1],
                "rows": {"r": {"pos": "V", "size": 1}}, "cols": {"c": {"pos": "V", "size": 1}},
                "cells": {"r:c:n": {"body": text}}}}},
    }}));
    raw(&parts).assemble()
}

#[test]
fn a_table_has_other_style_and_notes_have_no_level_style() {
    for property in properties() {
        // A step that is not there cannot be taken away: the mark or attribute, then otherStyle.
        for first in [0, 4, 5] {
            let deck = table_and_notes(&property, first);
            let Content::Table(table) = &deck.slides[0].page.elements[0].content else {
                panic!("not a table");
            };
            let cell = &table.cells[0].look.body[0];
            expect(&property, first, cell, &cell.runs[0], first);

            let notes = &deck.slides[0].notes[0];
            let mut property = Property {
                key: property.key,
                by_mark: property.by_mark,
                values: property.values.clone(),
                default: property.default.clone(),
            };
            if property.key == "size" {
                property.default = json!(1200);
            }
            let step = if first == 0 { 0 } else { 5 };
            expect(&property, first, notes, &notes.runs[0], step);
        }
    }
}
