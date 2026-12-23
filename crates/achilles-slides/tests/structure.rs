#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Where things stand: roots, keys, nested types, and what a new thing must bring.

mod support;

use std::collections::BTreeSet;

use serde_json::json;
use support::encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use support::{
    CLIENT, Client, Entries, OTHER, Put, Room, S, add_paragraph, any, base, blob, body_at,
    cell_entries, element_entries, id_of, make, map_at, page_entries, picture, set, track_entries,
    val, with, without,
};
use yrs::{Array, ArrayPrelim, Doc, Map, MapPrelim, XmlFragmentPrelim, XmlTextPrelim};

const KINDS: [&str; 5] = ["text", "shape", "line", "image", "table"];

#[test]
fn the_stored_deck_is_read() {
    let base = base();
    let room = base.room();
    assert!(!room.poisoned());
    assert!(!room.structure().is_empty());
}

#[test]
fn an_unknown_root_is_refused() {
    let base = base();
    let client = base.client();
    let extra = client.doc.get_or_insert_map("extra");
    let update = client.edit(|txn, _| {
        extra.insert(txn, "size", 1);
    });
    base.refused(&update, "a root of no name");

    let client = base.client();
    let list = client.doc.get_or_insert_array("pages");
    let update = client.edit(|txn, _| {
        list.push_back(txn, "s9");
    });
    base.refused(&update, "a list item in a Map root");

    let honest = base.edit(|txn, roots| {
        roots
            .settings
            .insert(txn, "size", any(&json!([914_400, 914_400])));
    });
    base.accepted(&honest, "the size of the slide");
}

#[test]
fn an_unknown_key_is_refused_everywhere() {
    let base = base();
    let place = |key: &'static str| {
        [
            base.edit(|txn, roots| {
                roots.settings.insert(txn, key, "x");
            }),
            base.edit(|txn, roots| {
                roots.page(txn, "s1").insert(txn, key, "x");
            }),
            base.edit(|txn, roots| {
                roots.element(txn, "s1", "e1").insert(txn, key, "x");
            }),
            base.edit(|txn, roots| {
                map_at(txn, &roots.table(txn, "rows"), "r1").insert(txn, key, "x");
            }),
            base.edit(|txn, roots| {
                map_at(txn, &roots.table(txn, "cells"), "r1:c1:n1").insert(txn, key, "x");
            }),
        ]
    };
    for (n, update) in place("colour").iter().enumerate() {
        base.refused(update, &format!("an unknown key at place {n}"));
    }
}

#[test]
fn a_key_stands_only_on_its_page_types() {
    let base = base();
    let on = |page: &'static str, key: &'static str, value: serde_json::Value| {
        base.edit(|txn, roots| {
            roots.page(txn, page).insert(txn, key, any(&value));
        })
    };
    base.refused(&on("m1", "hidden", json!(true)), "hidden on a master");
    base.refused(&on("l1", "hidden", json!(true)), "hidden on a layout");
    base.accepted(&on("s1", "hidden", json!(true)), "hidden on a slide");
    base.refused(
        &on("m1", "hideParent", json!(true)),
        "hideParent on a master",
    );
    base.accepted(
        &on("l1", "hideParent", json!(true)),
        "hideParent on a layout",
    );
    base.refused(&on("m1", "parent", json!("l1")), "a master has no parent");
    base.accepted(
        &on("l1", "parent", json!("m9")),
        "a layout changes its master",
    );
    let fonts = json!({"major": "Inter", "minor": "Inter"});
    base.refused(&on("s1", "fonts", fonts.clone()), "fonts on a slide");
    base.accepted(&on("m1", "fonts", fonts), "fonts on a master");
}

#[test]
fn a_key_stands_only_on_its_element_kinds() {
    let base = base();
    let on = |element: &'static str, key: &'static str, value: serde_json::Value| {
        base.edit(|txn, roots| {
            roots
                .element(txn, "s1", element)
                .insert(txn, key, any(&value));
        })
    };
    base.refused(&on("t1", "rot", json!(5)), "a table does not turn");
    base.accepted(&on("e1", "rot", json!(5)), "a text turns");
    base.refused(&on("e1", "image", json!("img1")), "a text has no picture");
    base.accepted(&on("p1", "image", json!("img1")), "a picture");
    base.refused(&on("e1", "geom", json!("rect")), "a text has no shape");
    base.accepted(&on("sh1", "geom", json!("ellipse")), "a shape");
    base.refused(
        &on("ln1", "fill", json!({"type": "none"})),
        "a line has no fill",
    );
    base.accepted(&on("sh1", "fill", json!({"type": "none"})), "a shape fill");
}

/// Makes a thing in one of the maps of things, with these keys.
fn add(place: &str, id: &str, entries: Entries) -> Vec<u8> {
    base().edit(|txn, roots| {
        let parent = match place {
            "pages" => roots.pages.clone(),
            "elements" => roots.elements(txn, "s1"),
            key => roots.table(txn, key),
        };
        make(txn, &parent, id, entries);
    })
}

/// The complete thing passes, and each of the same thing without one of its keys is refused.
fn every_key_is_needed(place: &str, id: &str, entries: &Entries, case: &str) {
    let base = base();
    base.accepted(&add(place, id, entries.clone()), case);
    for (key, _) in entries {
        let update = add(place, id, without(entries.clone(), key));
        base.refused(&update, &format!("{case} without {key}"));
    }
}

#[test]
fn a_new_page_brings_every_required_key() {
    for page_type in ["slide", "layout", "master"] {
        every_key_is_needed("pages", "n1", &page_entries(page_type), page_type);
    }
}

#[test]
fn a_new_element_brings_every_required_key() {
    for kind in KINDS {
        every_key_is_needed("elements", "n1", &element_entries(kind, false), kind);
    }
}

/// An element with `ph` takes its frame, and its picture, from the layout.
#[test]
fn a_placeholder_needs_no_frame_and_no_picture() {
    let base = base();
    for kind in ["text", "shape", "image", "table"] {
        let entries = element_entries(kind, true);
        base.accepted(&add("elements", "n1", entries.clone()), kind);
        let framed = with(entries, "frame", val(json!([0, 0, 1, 1])));
        base.accepted(&add("elements", "n1", framed), kind);
    }
}

#[test]
fn a_new_row_column_and_cell_bring_every_required_key() {
    every_key_is_needed("rows", "r9", &track_entries(), "a row");
    every_key_is_needed("cols", "c9", &track_entries(), "a column");
    every_key_is_needed("cells", "r9:c9:n9", &cell_entries(), "a cell");
}

#[test]
fn the_type_and_kind_may_stand_after_the_other_keys() {
    let base = base();
    let mut entries = element_entries("table", true);
    entries.reverse();
    base.accepted(&add("elements", "n1", entries), "kind and ph last");
    let mut entries = page_entries("master");
    entries.reverse();
    base.accepted(&add("pages", "n1", entries), "type last");
}

#[test]
fn a_new_thing_of_no_known_type_is_refused() {
    let base = base();
    let chart = with(element_entries("text", false), "kind", val(json!("chart")));
    base.refused(&add("elements", "n1", chart), "an unknown kind");
    let notes = with(page_entries("slide"), "type", val(json!("note")));
    base.refused(&add("pages", "n1", notes), "an unknown type");
}

#[test]
fn a_fixed_key_is_written_only_when_the_thing_is_made() {
    let base = base();
    // No value of `ph` stands on `e1`, so nothing is deleted and only the rule of the key speaks.
    let late = base.edit(|txn, roots| {
        let element = roots.element(txn, "s1", "e1");
        element.insert(txn, "ph", any(&json!(["body", 1])));
    });
    base.refused(&late, "ph added later");
    let again = |key: &'static str, value: &'static str| {
        base.edit(|txn, roots| {
            roots.element(txn, "s1", "e1").insert(txn, key, value);
        })
    };
    base.refused(&again("kind", "shape"), "a kind changed");
    base.refused(&again("kind", "text"), "a kind written again");
    let page = base.edit(|txn, roots| {
        roots.page(txn, "s1").insert(txn, "type", "layout");
    });
    base.refused(&page, "a type changed");
}

#[test]
fn a_nested_type_is_never_replaced() {
    let base = base();
    let replaced = |of: &'static str, key: &'static str, put: Put| {
        base.edit(|txn, roots| {
            let map = match of {
                "page" => roots.page(txn, "s1"),
                "cell" => map_at(txn, &roots.table(txn, "cells"), "r1:c1:n1"),
                element => roots.element(txn, "s1", element),
            };
            set(txn, &map, key, put.clone());
        })
    };
    for (of, key, put) in [
        ("page", "elements", Put::Map),
        ("page", "notes", Put::Body),
        ("e1", "body", Put::Body),
        ("t1", "rows", Put::Map),
        ("t1", "cells", Put::Map),
        ("cell", "body", Put::Body),
    ] {
        base.refused(&replaced(of, key, put), &format!("{of} {key}"));
    }
}

#[test]
fn a_shared_type_stands_only_where_the_key_takes_one() {
    let base = base();
    let named = with(element_entries("text", false), "name", Put::Map);
    base.refused(&add("elements", "n1", named), "a Map as a name");
    let body = with(element_entries("text", false), "body", Put::Map);
    base.refused(&add("elements", "n1", body), "a Map as a body");
    let elements = with(page_entries("slide"), "elements", Put::Body);
    base.refused(&add("pages", "n1", elements), "a fragment as elements");
    let notes = with(page_entries("slide"), "notes", val(json!("Hello")));
    base.refused(&add("pages", "n1", notes), "a value as notes");
    let elements = with(page_entries("slide"), "elements", val(json!({})));
    base.refused(&add("pages", "n1", elements), "a value as elements");

    let array = base.edit(|txn, roots| {
        let element = roots.element(txn, "s1", "e1");
        element.insert(txn, "frame", ArrayPrelim::default());
    });
    base.refused(&array, "an Array as a frame");
    let text = base.edit(|txn, roots| {
        let element = make(
            txn,
            &roots.elements(txn, "s1"),
            "n1",
            without(element_entries("text", false), "body"),
        );
        element.insert(txn, "body", XmlTextPrelim::new(""));
    });
    base.refused(&text, "a text as a body");
    let sub = base.edit(|txn, roots| {
        roots
            .element(txn, "s1", "e1")
            .insert(txn, "name", Doc::new());
    });
    base.refused(&sub, "a subdocument");
    let value = base.edit(|txn, roots| {
        roots.elements(txn, "s1").insert(txn, "n1", "x");
    });
    base.refused(&value, "a value as an element");
    let fragment = base.edit(|txn, roots| {
        roots.pages.insert(txn, "n1", XmlFragmentPrelim::default());
    });
    base.refused(&fragment, "a fragment as a page");
}

#[test]
fn the_key_of_a_thing_is_an_id() {
    let base = base();
    let long = "a".repeat(17);
    let longest = "a".repeat(16);
    for (place, bad, good, entries) in [
        ("pages", "a b", "a-b", page_entries("slide")),
        (
            "elements",
            long.as_str(),
            longest.as_str(),
            element_entries("line", false),
        ),
        ("rows", "r:9", "r9", track_entries()),
        ("cols", "", "c9", track_entries()),
        ("cells", "r1:c1", "r1:c1:n9", cell_entries()),
    ] {
        base.refused(
            &add(place, bad, entries.clone()),
            &format!("{place} {bad:?}"),
        );
        base.accepted(&add(place, good, entries), &format!("{place} {good:?}"));
    }
}

/// Two people who make the same id at once: the second update deletes nothing, and is still
/// refused, for the first thing would be lost under it.
#[test]
fn the_key_of_a_thing_is_used_once() {
    let base = base();
    let pairs: [(&str, &str, Entries); 3] = [
        ("pages", "n1", page_entries("slide")),
        ("elements", "n1", element_entries("line", false)),
        ("rows", "r9", track_entries()),
    ];
    for (place, id, entries) in pairs {
        let make_it = |client: u64, id: &str| {
            Client::new(client, &base.bytes).edit(|txn, roots| {
                let parent = match place {
                    "pages" => roots.pages.clone(),
                    "elements" => roots.elements(txn, "s1"),
                    key => roots.table(txn, key),
                };
                make(txn, &parent, id, entries.clone());
            })
        };
        let mut room = base.room();
        room.run(&make_it(CLIENT, id)).unwrap();
        let before = (room.snapshot(), room.structure());
        assert_eq!(room.check(&make_it(OTHER, id)), Err(S), "{place}");
        assert_eq!((room.snapshot(), room.structure()), before, "{place}");
        room.run(&make_it(OTHER, "n2")).unwrap();
    }
}

#[test]
fn an_image_entry_is_written_once() {
    let base = base();
    let entry = |client: u64, id: &str, value: serde_json::Value| {
        Client::new(client, &base.bytes).edit(|txn, roots| {
            roots.images.insert(txn, id, any(&value));
        })
    };
    base.refused(&entry(CLIENT, "img1", picture(2)), "an entry rewritten");

    let mut room = base.room();
    let taken = room.run(&entry(CLIENT, "img2", picture(2)));
    assert_eq!(taken, Ok(BTreeSet::from([blob(2)])));
    let before = (room.snapshot(), room.structure());
    assert_eq!(room.check(&entry(OTHER, "img2", picture(3))), Err(S));
    assert_eq!((room.snapshot(), room.structure()), before);
    let taken = room.run(&entry(OTHER, "img3", picture(3)));
    assert_eq!(taken, Ok(BTreeSet::from([blob(3)])));
}

#[test]
fn an_image_entry_has_its_shape() {
    let base = base();
    let entry = |id: &'static str, value: serde_json::Value| {
        base.edit(|txn, roots| {
            roots.images.insert(txn, id, any(&value));
        })
    };
    let source = picture(2)[0].clone();
    for (value, case) in [
        (json!([source, 640]), "no height"),
        (json!([source, 640, 480, 1]), "a fourth value"),
        (json!([source, 0, 480]), "no width"),
        (json!([source, 640, 16_385]), "too high"),
        (
            json!(["https://example.com/a.png", 640, 480]),
            "a source elsewhere",
        ),
        (json!("img"), "no list"),
    ] {
        base.refused(&entry("img2", value), case);
    }
    base.refused(&entry("img 2", picture(2)), "a key that is no id");
    base.accepted(
        &entry("img2", json!([source, 1, 16_384])),
        "the least and the most",
    );
    let shared = base.edit(|txn, roots| {
        roots.images.insert(txn, "img2", MapPrelim::default());
    });
    base.refused(&shared, "a Map as an entry");
}

/// One update written block by block, for what no yrs client writes.
fn raw(blocks: Vec<BlockSpec>) -> Vec<u8> {
    let blocks = blocks.into_iter().map(RawBlock::item).collect();
    UpdateSpec::one_client(CLIENT, 0, blocks).encode()
}

#[test]
fn a_fixed_key_has_one_value() {
    let base = base();
    let client = base.client();
    let elements = {
        let txn = yrs::Transact::transact(&client.doc);
        id_of(&client.roots.elements(&txn, "s1"))
    };
    let text = |value: &str| ContentSpec::Any(vec![AnySpec::Text(value.to_owned())]);
    let element = (CLIENT, 0);
    let line = |kinds: u32| {
        let mut blocks = vec![
            BlockSpec::child(elements, ContentSpec::TypeOther(1)).with_parent_sub("n1"),
            BlockSpec::child(element, text("a")).with_parent_sub("pos"),
            BlockSpec::child(
                element,
                ContentSpec::Any(vec![AnySpec::Array(vec![
                    AnySpec::Int(0),
                    AnySpec::Int(0),
                    AnySpec::Int(1),
                    AnySpec::Int(1),
                ])]),
            )
            .with_parent_sub("frame"),
            BlockSpec::child(element, text("line")).with_parent_sub("kind"),
        ];
        for _ in 1..kinds {
            blocks.push(BlockSpec::child(element, text("line")).with_parent_sub("kind"));
        }
        raw(blocks)
    };
    base.accepted(&line(1), "one kind");
    base.refused(&line(2), "two kinds");
}

#[test]
fn an_empty_room_takes_a_complete_deck() {
    // The rule of the first content comes with the seed, in the next change.
    let mut room = Room::empty();
    let deck = support::deck();
    assert!(room.run(&deck).is_ok());
    assert!(!room.poisoned());
}

#[test]
fn a_body_made_with_no_paragraph_is_taken() {
    let base = base();
    let update = base.edit(|txn, roots| {
        let element = make(
            txn,
            &roots.elements(txn, "s1"),
            "n1",
            without(element_entries("text", false), "body"),
        );
        element.insert(txn, "body", XmlFragmentPrelim::default());
        let body = body_at(txn, &element, "body");
        add_paragraph(txn, &body);
    });
    base.accepted(&update, "a body made in two steps of one transaction");
}
