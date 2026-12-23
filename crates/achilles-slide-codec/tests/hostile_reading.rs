#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Parts no writer makes: the reader never panics, and the largest deck the limits allow reads
//! fast.

mod shared;

use std::time::{Duration, Instant};

use achilles_slide_codec::Value;
use achilles_slide_codec::deck::Content;
use achilles_slide_codec::keys::{CELL_KEYS, Kind, PageType, TRACK_KEYS, element_keys, page_keys};
use achilles_slide_codec::limits::{
    MAX_DECK_CELLS, MAX_ELEMENTS, MAX_IMAGES, MAX_LAYOUTS, MAX_LIVE_PAGE_ELEMENTS, MAX_LIVE_SLIDES,
    MAX_MASTERS, MAX_PAGES,
};
use serde_json::{Map, Value as Json, json};
use shared::parts::raw;
use shared::value;

struct Random(u64);

impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % limit as u64) as usize
    }

    fn pick<'a, T>(&mut self, from: &'a [T]) -> &'a T {
        &from[self.below(from.len())]
    }
}

#[test]
fn a_page_that_names_itself_or_the_wrong_kind_reads_the_default_parents() {
    let parts = value(&json!({"pages": {
        "m": {"type": "master", "pos": "V"},
        "l": {"type": "layout", "pos": "V", "parent": "s"},
        "s": {"type": "slide", "pos": "V", "parent": "s"},
    }}));
    let deck = raw(&parts).assemble();
    assert_eq!(deck.slides[0].layout, Some(0));
    assert_eq!(deck.layouts[0].master, Some(0));
}

#[test]
fn a_deck_without_a_layout_or_a_master_reads() {
    for pages in [
        json!({"s": {"type": "slide", "pos": "V", "parent": "s"}}),
        json!({"m": {"type": "master", "pos": "V"}, "s": {"type": "slide", "pos": "V"}}),
        json!({"l": {"type": "layout", "pos": "V"}, "s": {"type": "slide", "pos": "V"}}),
    ] {
        let parts = value(&json!({ "pages": pages }));
        let deck = raw(&parts).assemble();
        assert_eq!(deck.slides.len(), 1);
        let _ = deck.data();
        let _ = deck.search_text();
    }
}

#[test]
fn two_thousand_pages_with_one_parent_read() {
    let mut pages = Map::new();
    pages.insert(
        "p0".into(),
        json!({"type": "layout", "pos": "V", "parent": "p0"}),
    );
    for at in 1..MAX_PAGES {
        let kind = if at % 2 == 0 { "slide" } else { "layout" };
        pages.insert(
            format!("p{at}"),
            json!({"type": kind, "pos": "V", "parent": "p0"}),
        );
    }
    let parts = value(&json!({ "pages": pages }));
    let deck = raw(&parts).assemble();
    assert_eq!(deck.slides.len() + deck.layouts.len(), MAX_PAGES);
    assert!(deck.slides.iter().all(|slide| slide.layout.is_some()));
}

/// Values a rule takes and values it refuses.
const WORDS: &[&str] = &[
    "",
    "slide",
    "layout",
    "master",
    "text",
    "shape",
    "line",
    "image",
    "table",
    "title",
    "body",
    "object",
    "none",
    "number",
    "bullet",
    "a.",
    "i)",
    "V",
    "A",
    "p0",
    "p1",
    "p2",
    "e0",
    "r0",
    "r1",
    "c0",
    "c1",
    "i0",
    "paragraph",
    "#102030",
    "tx1",
    "bg1",
    "rect",
    "1.",
];
const NUMBERS: &[f64] = &[
    0.0, 1.0, 2.0, 8.0, 1800.0, 4000.0, 100_000.0, -1.0, 0.5, 1e30,
];

fn any(random: &mut Random, depth: usize) -> Json {
    let kinds = if depth == 0 { 3 } else { 5 };
    match random.below(kinds) {
        0 => json!(random.pick(WORDS)),
        1 => json!(random.pick(NUMBERS)),
        2 => json!(random.below(2) == 0),
        3 => (0..random.below(5))
            .map(|_| any(random, depth - 1))
            .collect(),
        _ => {
            const KEYS: &[&str] = &[
                "type", "c", "color", "value", "off", "href", "page", "image", "stops", "angle",
                "width", "size", "list", "start", "level", "tx1", "bg1",
            ];
            let entry =
                |random: &mut Random| ((*random.pick(KEYS)).to_owned(), any(random, depth - 1));
            Json::Object((0..random.below(4)).map(|_| entry(random)).collect())
        }
    }
}

/// Most keys of a table, each with a value that is often one of its own.
fn keys<'a>(random: &mut Random, names: impl Iterator<Item = &'a str>) -> Map<String, Json> {
    let mut map = Map::new();
    for name in names {
        if random.below(3) == 0 {
            continue;
        }
        let good = match name {
            "type" => json!(random.pick(&["slide", "slide", "layout", "master"])),
            "kind" => json!(random.pick(&["text", "shape", "line", "image", "table"])),
            "pos" => json!(random.pick(&["A", "V", "z"])),
            "parent" => json!(format!("p{}", random.below(8))),
            "ph" => json!([random.pick(&["title", "body", "footer"]), random.below(3)]),
            "frame" => json!([1, 2, 3, 4]),
            "spanTo" => json!([
                format!("r{}", random.below(5)),
                format!("c{}", random.below(5))
            ]),
            "size" => json!(1 + random.below(100)),
            _ => any(random, 3),
        };
        let value = if random.below(5) == 0 {
            any(random, 3)
        } else {
            good
        };
        map.insert(name.to_owned(), value);
    }
    map
}

fn blocks(random: &mut Random) -> Json {
    let piece = |random: &mut Random| {
        if random.below(4) == 0 {
            json!({"element": random.pick(&["hardBreak", "slideNumber", "x"])})
        } else {
            let marks: Map<String, Json> = (0..random.below(3))
                .map(|_| {
                    let name = random.pick(&["bold", "size", "color", "link", "x"]);
                    ((*name).to_owned(), any(random, 2))
                })
                .collect();
            json!({"text": random.pick(WORDS), "marks": marks})
        }
    };
    let block = |random: &mut Random| {
        let attrs = keys(
            random,
            ["level", "list", "numbering", "start", "align"].into_iter(),
        );
        let content: Vec<Json> = (0..random.below(4)).map(|_| piece(random)).collect();
        let name = if random.below(8) == 0 {
            "x"
        } else {
            "paragraph"
        };
        json!({"name": name, "attrs": attrs, "content": content})
    };
    (0..random.below(5)).map(|_| block(random)).collect()
}

fn element(random: &mut Random) -> Json {
    let kind = *random.pick(&[
        Kind::Text,
        Kind::Shape,
        Kind::Line,
        Kind::Image,
        Kind::Table,
    ]);
    let names = element_keys(kind).map(|key| key.name);
    let mut element = keys(random, names);
    element.insert("body".into(), blocks(random));
    for (prefix, container) in [("r", "rows"), ("c", "cols")] {
        let tracks: Map<String, Json> = (0..random.below(5))
            .map(|at| {
                let track = keys(random, TRACK_KEYS.iter().map(|key| key.name));
                (format!("{prefix}{at}"), Json::Object(track))
            })
            .collect();
        element.insert(container.into(), Json::Object(tracks));
    }
    let cells: Map<String, Json> = (0..random.below(12))
        .map(|_| {
            let mut cell = keys(random, CELL_KEYS.iter().map(|key| key.name));
            cell.insert("body".into(), blocks(random));
            let key = format!(
                "r{}:c{}:n{}",
                random.below(5),
                random.below(5),
                random.below(3)
            );
            (key, Json::Object(cell))
        })
        .collect();
    element.insert("cells".into(), Json::Object(cells));
    Json::Object(element)
}

#[test]
fn generated_parts_never_panic() {
    let mut random = Random(0x9e37_79b9_7f4a_7c15);
    for _ in 0..1_500 {
        let pages: Map<String, Json> = (0..random.below(8))
            .map(|at| {
                let kind = *random.pick(&[PageType::Slide, PageType::Layout, PageType::Master]);
                let mut page = keys(&mut random, page_keys(kind).map(|key| key.name));
                let elements: Map<String, Json> = (0..random.below(5))
                    .map(|at| (format!("e{at}"), element(&mut random)))
                    .collect();
                page.insert("elements".into(), Json::Object(elements));
                page.insert("notes".into(), blocks(&mut random));
                (format!("p{at}"), Json::Object(page))
            })
            .collect();
        let parts = value(&json!({
            "settings": {"size": [any(&mut random, 1), 914_400]},
            "images": {"i0": any(&mut random, 2)},
            "pages": pages,
        }));
        let deck = raw(&parts).assemble();
        let _ = deck.data();
        let _ = deck.search_text();
    }
}

/// The most of everything that a deck may hold, shaped so that a search through all elements for
/// each element would show: every layout is full of placeholders, and every slide placeholder
/// takes from one.
fn largest() -> Value {
    let body = json!([{"name": "paragraph", "attrs": {"list": "number", "level": 1},
        "content": [{"text": "word", "marks": {"bold": {}}}]}]);
    let placeholder = |at: usize| json!({"kind": "text", "pos": format!("A{at}1"), "ph": ["body", at], "body": body});
    let mut pages = Map::new();
    let mut elements = 0;
    for at in 0..MAX_MASTERS {
        pages.insert(
            format!("m{at}"),
            json!({"type": "master", "pos": "V", "elements": {}}),
        );
    }
    let mut full = |count: usize| -> Json {
        let count = count.min(MAX_ELEMENTS - elements);
        elements += count;
        Json::Object(
            (0..count)
                .map(|at| (format!("e{at}"), placeholder(at)))
                .collect(),
        )
    };
    for at in 0..MAX_LAYOUTS {
        let count = if at < 20 { MAX_LIVE_PAGE_ELEMENTS } else { 0 };
        let parent = format!("m{}", at % MAX_MASTERS);
        pages.insert(
            format!("l{at}"),
            json!({"type": "layout", "pos": "V", "parent": parent, "elements": full(count)}),
        );
    }
    // One slide of the tables below is added to these.
    let live = MAX_LIVE_SLIDES - 1;
    for at in 0..MAX_PAGES - MAX_MASTERS - MAX_LAYOUTS - 1 {
        let count = if at < live { 20 } else { 0 };
        let mut slide = json!({"type": "slide", "pos": "V", "parent": format!("l{}", at % 20),
            "elements": full(count), "notes": body});
        if at >= live {
            slide["deleted"] = json!(true);
        }
        pages.insert(format!("s{at}"), slide);
    }
    // 40,000 cells, each with a merge over all that follow it, in tables of 75 by 75.
    let tracks = |prefix: &str| {
        let track = |at: usize| {
            (
                format!("{prefix}{at}"),
                json!({"pos": format!("A{at:02}1"), "size": 1}),
            )
        };
        Json::Object((0..75).map(track).collect())
    };
    let tables: Map<String, Json> = (0..MAX_DECK_CELLS / 75 / 75 + 1)
        .map(|table| {
            let count = (MAX_DECK_CELLS - (table * 75 * 75).min(MAX_DECK_CELLS)).min(75 * 75);
            let cells: Map<String, Json> = (0..count)
                .map(|at| {
                    let cell = json!({"spanTo": ["r74", "c74"], "body": body});
                    (format!("r{}:c{}:n", at / 75, at % 75), cell)
                })
                .collect();
            let table_element = json!({"kind": "table", "pos": "V", "rows": tracks("r"),
                "cols": tracks("c"), "cells": cells});
            (format!("t{table}"), table_element)
        })
        .collect();
    pages.insert(
        "st".into(),
        json!({"type": "slide", "pos": "W", "parent": "l0", "elements": tables}),
    );
    let images: Map<String, Json> = (0..MAX_IMAGES)
        .map(|at| {
            let src = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
            (format!("i{at}"), json!([src, 1, 1]))
        })
        .collect();
    value(&json!({ "pages": pages, "images": images }))
}

#[test]
fn the_largest_deck_reads_within_seconds() {
    let parts = largest();
    let raw = raw(&parts);
    let start = Instant::now();
    let deck = raw.assemble();
    let search = deck.search_text();
    let took = start.elapsed();
    assert!(took < Duration::from_secs(5), "took {took:?}");
    assert_eq!(deck.images.len(), MAX_IMAGES);
    assert_eq!(deck.slides.len(), MAX_LIVE_SLIDES);
    assert!(search.contains("word"));
    let stored = deck.slides.iter().flat_map(|slide| &slide.page.elements);
    let cells: usize = stored
        .filter_map(|element| match &element.content {
            Content::Table(table) => Some(table.cells.len()),
            _ => None,
        })
        .sum();
    assert_eq!(cells, MAX_DECK_CELLS);
}
