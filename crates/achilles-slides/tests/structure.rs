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
    CLIENT, Client, Entries, OTHER, Put, Room, S, any, base, blob, cell_entries, element_entries,
    id_of, make, map_at, page_entries, picture, set, track_entries, val, with, without,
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
    for (place, key, entries) in [
        ("pages", "type", page_entries("slide")),
        ("elements", "kind", element_entries("text", false)),
        ("elements", "ph", element_entries("image", false)),
    ] {
        let shared = with(entries, key, Put::Map);
        base.refused(&add(place, "n1", shared), &format!("a Map as {key}"));
    }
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

/// A text of the encoder as one value.
fn word(value: &str) -> ContentSpec {
    ContentSpec::Any(vec![AnySpec::Text(value.to_owned())])
}

fn list(values: Vec<AnySpec>) -> ContentSpec {
    ContentSpec::Any(vec![AnySpec::Array(values)])
}

/// A new thing `n1` written block by block, as no yrs client writes it: its Map at clock 0, then
/// one block for each entry. The last `deleted` clocks are deleted in the same update.
fn written(place: &str, entries: &[(&str, ContentSpec)], deleted: u32) -> Vec<u8> {
    let client = base().client();
    let map = match place {
        "pages" => BlockSpec::root(ContentSpec::TypeOther(1), "pages"),
        _ => {
            let txn = yrs::Transact::transact(&client.doc);
            let elements = id_of(&client.roots.elements(&txn, "s1"));
            BlockSpec::child(elements, ContentSpec::TypeOther(1))
        }
    };
    let mut blocks = vec![RawBlock::item(map.with_parent_sub("n1"))];
    for (key, content) in entries {
        let block = BlockSpec::child((CLIENT, 0), content.clone()).with_parent_sub(key);
        blocks.push(RawBlock::item(block));
    }
    let clocks: u32 = blocks.iter().map(RawBlock::len).sum();
    let mut update = UpdateSpec::one_client(CLIENT, 0, blocks);
    if deleted > 0 {
        update = update.with_deletes(vec![(CLIENT, vec![(clocks - deleted, deleted)])]);
    }
    update.encode()
}

/// The fixed keys and the nested types of a new thing stand once, and nothing that a new thing
/// must have is gone by the end of the update that makes it.
#[test]
fn a_new_thing_is_written_whole_and_once() {
    let base = base();
    let number = AnySpec::Int;
    let line = vec![
        ("frame", list([0, 0, 1, 1].map(number).to_vec())),
        ("pos", word("a")),
        ("kind", word("line")),
    ];
    let picture = vec![
        ("pos", word("a")),
        ("kind", word("image")),
        ("ph", list(vec![AnySpec::Text("body".into()), number(1)])),
    ];
    let layout = vec![
        ("pos", word("a")),
        ("type", word("layout")),
        ("parent", word("m1")),
        ("elements", ContentSpec::TypeOther(1)),
    ];
    let text = vec![
        ("pos", word("a")),
        ("kind", word("text")),
        ("frame", line[0].1.clone()),
        ("body", ContentSpec::TypeOther(4)),
    ];
    for (place, entries, again) in [
        ("elements", &line, "kind"),
        ("elements", &picture, "ph"),
        ("pages", &layout, "type"),
        ("pages", &layout, "elements"),
        ("elements", &text, "body"),
    ] {
        base.accepted(&written(place, entries, 0), again);
        let mut twice = entries.clone();
        let second = entries.iter().find(|(key, _)| *key == again).unwrap();
        twice.push(second.clone());
        base.refused(&written(place, &twice, 0), &format!("a second {again}"));
    }

    let kinds = ContentSpec::Any(vec![AnySpec::Text("line".into()); 2]);
    let mut two = line.clone();
    two[2].1 = kinds;
    base.refused(&written("elements", &two, 0), "two kinds in one block");
    base.refused(&written("elements", &two, 2), "two kinds, both deleted");
    base.refused(&written("elements", &line, 1), "a kind deleted at once");
    let mut last = line.clone();
    last.swap(1, 2);
    base.accepted(&written("elements", &last, 0), "the position last");
    base.refused(&written("elements", &last, 1), "a position deleted at once");
}

/// An `images` entry is one value, written once, that no update takes back.
#[test]
fn an_image_entry_is_one_value_that_stays() {
    let base = base();
    let entry = |values: usize, deleted: Option<(u32, u32)>| {
        let value = AnySpec::Array(vec![
            AnySpec::Text(format!("/v1/blobs/{}", blob(2))),
            AnySpec::Int(640),
            AnySpec::Int(480),
        ]);
        let content = ContentSpec::Any(vec![value; values]);
        let block = BlockSpec::root(content, "images").with_parent_sub("img2");
        let mut update = UpdateSpec::one_client(CLIENT, 0, vec![RawBlock::item(block)]);
        if let Some(range) = deleted {
            update = update.with_deletes(vec![(CLIENT, vec![range])]);
        }
        update.encode()
    };
    base.accepted(&entry(1, None), "one value");
    base.refused(&entry(1, Some((0, 1))), "deleted at once");
    base.refused(&entry(2, None), "two values");
    base.refused(&entry(2, Some((1, 1))), "two values, the second deleted");
    base.refused(&entry(2, Some((0, 2))), "two values, both deleted");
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
    });
    base.accepted(&update, "a body with no paragraph");
}
