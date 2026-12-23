#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What may be deleted: paragraphs, text, marks, inline elements and values. Never a shared type
//! or an `images` entry, and never the last value of a required key.

mod support;

use std::collections::BTreeSet;

use serde_json::json;
use support::encoder::{RawBlock, UpdateSpec};
use support::{
    Base, CLIENT, Client, OTHER, Roots, SERVER, any, base, element_entries, make, map_at,
    paragraph, run_of, track_entries,
};
use yrs::types::Attrs;
use yrs::{
    Any, ClientID, Map, ReadTxn, Text, Transact, TransactionMut, Xml, XmlElementPrelim, XmlFragment,
};

type Change = fn(&mut TransactionMut<'_>, &Roots);

#[test]
fn a_shared_type_is_never_deleted() {
    let base = base();
    let cases: [(&str, Change); 14] = [
        ("a page", |txn, roots| {
            roots.pages.remove(txn, "s1");
        }),
        ("an element", |txn, roots| {
            roots.elements(txn, "s1").remove(txn, "ln1");
        }),
        ("a row", |txn, roots| {
            roots.table(txn, "rows").remove(txn, "r2");
        }),
        ("a column", |txn, roots| {
            roots.table(txn, "cols").remove(txn, "c1");
        }),
        ("a cell", |txn, roots| {
            roots.table(txn, "cells").remove(txn, "r1:c1:n1");
        }),
        ("elements", |txn, roots| {
            roots.page(txn, "s1").remove(txn, "elements");
        }),
        ("the elements of a layout", |txn, roots| {
            roots.page(txn, "l1").remove(txn, "elements");
        }),
        ("rows", |txn, roots| {
            roots.element(txn, "s1", "t1").remove(txn, "rows");
        }),
        ("cols", |txn, roots| {
            roots.element(txn, "s1", "t1").remove(txn, "cols");
        }),
        ("cells", |txn, roots| {
            roots.element(txn, "s1", "t1").remove(txn, "cells");
        }),
        ("notes", |txn, roots| {
            roots.page(txn, "s1").remove(txn, "notes");
        }),
        ("the body of a text", |txn, roots| {
            roots.element(txn, "s1", "e1").remove(txn, "body");
        }),
        ("the body of a cell", |txn, roots| {
            map_at(txn, &roots.table(txn, "cells"), "r1:c1:n1").remove(txn, "body");
        }),
        ("an image entry", |txn, roots| {
            roots.images.remove(txn, "img1");
        }),
    ];
    for (case, change) in cases {
        base.refused(&base.edit(change), case);
    }
}

#[test]
fn what_an_update_makes_it_cannot_delete() {
    let base = base();
    let made = |keep: bool| {
        base.edit(move |txn, roots| {
            let rows = roots.table(txn, "rows");
            make(txn, &rows, "r9", track_entries());
            if !keep {
                rows.remove(txn, "r9");
            }
        })
    };
    base.refused(&made(false), "a row made and deleted");
    base.accepted(&made(true), "a row made");
}

/// One range over everything the server wrote, which a yrs client never sends in one delete.
#[test]
fn a_range_over_many_things_is_refused() {
    let base = base();
    let client = base.client();
    let written = client
        .doc
        .transact()
        .state_vector()
        .get(&ClientID::new(SERVER));
    let nothing = UpdateSpec {
        clients: Vec::new(),
        ..UpdateSpec::one_client(CLIENT, 0, Vec::<RawBlock>::new())
    };
    let wide = nothing.with_deletes(vec![(SERVER, vec![(0, written)])]);
    base.refused(&wide.encode(), "a wide range");
}

#[test]
fn an_optional_value_may_be_deleted() {
    let base = base();
    for (of, key, value) in [
        ("e1", "name", json!("Title")),
        ("e1", "rot", json!(5)),
        ("s1", "hidden", json!(true)),
        ("e1", "deleted", json!(true)),
    ] {
        let client = base.client();
        let target = |txn: &TransactionMut<'_>, roots: &Roots| match of {
            "s1" => roots.page(txn, of),
            element => roots.element(txn, "s1", element),
        };
        let written = client.edit(|txn, roots| {
            target(txn, roots).insert(txn, key, any(&value));
        });
        let removed = client.edit(|txn, roots| {
            target(txn, roots).remove(txn, key);
        });
        let mut room = base.room();
        room.run(&written).unwrap();
        assert_eq!(room.run(&removed), Ok(BTreeSet::new()), "{of} {key}");
    }
}

#[test]
fn the_frame_and_the_picture_are_deleted_only_on_a_placeholder() {
    let base = base();
    let removed = |element: &'static str, key: &'static str| {
        base.edit(|txn, roots| {
            roots.element(txn, "s1", element).remove(txn, key);
        })
    };
    base.refused_after_apply(&removed("e1", "frame"), "the frame of a text");
    base.refused_after_apply(&removed("p1", "image"), "the picture of a picture");
    base.accepted(&removed("h1", "frame"), "the frame of a placeholder");

    let client = base.client();
    let made = client.edit(|txn, roots| {
        let elements = roots.elements(txn, "s1");
        let entries = element_entries("image", true);
        let picture = make(txn, &elements, "h2", entries);
        picture.insert(txn, "image", "img1");
    });
    let gone = client.edit(|txn, roots| {
        roots.element(txn, "s1", "h2").remove(txn, "image");
    });
    let mut room = base.room();
    room.run(&made).unwrap();
    assert_eq!(room.run(&gone), Ok(BTreeSet::new()));
}

#[test]
fn a_required_value_is_never_the_last_one_deleted() {
    let base = base();
    let cases: [(&str, Change); 8] = [
        ("the position of an element", |txn, roots| {
            roots.element(txn, "s1", "e1").remove(txn, "pos");
        }),
        ("the position of a page", |txn, roots| {
            roots.page(txn, "s1").remove(txn, "pos");
        }),
        ("the parent of a slide", |txn, roots| {
            roots.page(txn, "s1").remove(txn, "parent");
        }),
        ("the colours of a master", |txn, roots| {
            roots.page(txn, "m1").remove(txn, "colors");
        }),
        ("the fonts of a master", |txn, roots| {
            roots.page(txn, "m1").remove(txn, "fonts");
        }),
        ("the shape of a shape", |txn, roots| {
            roots.element(txn, "s1", "sh1").remove(txn, "geom");
        }),
        ("the size of a row", |txn, roots| {
            map_at(txn, &roots.table(txn, "rows"), "r1").remove(txn, "size");
        }),
        ("the position of a column", |txn, roots| {
            map_at(txn, &roots.table(txn, "cols"), "c1").remove(txn, "pos");
        }),
    ];
    for (case, change) in cases {
        base.refused_after_apply(&base.edit(change), case);
    }
    let settings = base.edit(|txn, roots| {
        roots.settings.remove(txn, "size");
    });
    base.accepted(&settings, "the size of the slide is optional");
}

#[test]
fn a_fixed_value_is_never_deleted() {
    let base = base();
    let cases: [(&str, Change); 3] = [
        ("a type", |txn, roots| {
            roots.page(txn, "s1").remove(txn, "type");
        }),
        ("a kind", |txn, roots| {
            roots.element(txn, "s1", "e1").remove(txn, "kind");
        }),
        ("a ph", |txn, roots| {
            roots.element(txn, "s1", "h1").remove(txn, "ph");
        }),
    ];
    for (case, change) in cases {
        base.refused(&base.edit(change), case);
    }
}

/// Two people set one key at once. The one whose value lost removes it, which names a value the
/// room has deleted already.
#[test]
fn a_value_that_lost_may_be_named_in_a_delete() {
    let base = base();
    let (low, high) = (base.client(), Client::new(OTHER, &base.bytes));
    let move_to = |client: &Client, pos: &str| {
        client.edit(|txn, roots| {
            roots.element(txn, "s1", "e1").insert(txn, "pos", pos);
        })
    };
    let lost = move_to(&low, "b");
    let won = move_to(&high, "c");
    // Of two values written at once the one of the higher client id stands.
    let removal = low.edit(|txn, roots| {
        roots.element(txn, "s1", "e1").remove(txn, "pos");
    });
    let mut room = base.room();
    room.run(&lost).unwrap();
    room.run(&won).unwrap();
    assert_eq!(room.run(&removal), Ok(BTreeSet::new()));
    assert!(!room.poisoned());
}

/// The text `e1` holds, then a hard break and a slide number in its first paragraph.
fn with_inline(base: &Base) -> (Client, Vec<u8>) {
    let client = base.client();
    let update = client.edit(|txn, roots| {
        let first = paragraph(txn, &roots.body(txn, "e1"), 0);
        first.push_back(txn, XmlElementPrelim::empty("hardBreak"));
        first.push_back(txn, XmlElementPrelim::empty("slideNumber"));
        first.insert_attribute(txn, "align", "center");
        let run = run_of(txn, &first);
        let bold = Attrs::from([("bold".into(), Any::Map(Default::default()))]);
        run.format(txn, 0, 5, bold);
    });
    (client, update)
}

#[test]
fn what_a_person_types_may_be_deleted() {
    let base = base();
    let cases: [(&str, Change); 5] = [
        ("characters", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            run_of(txn, &first).remove_range(txn, 1, 3);
        }),
        ("a mark", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            let run = run_of(txn, &first);
            run.format(txn, 0, 5, Attrs::from([("bold".into(), Any::Null)]));
        }),
        ("inline elements", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            let len = first.len(txn);
            first.remove_range(txn, 1, len - 1);
        }),
        ("an attribute", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            first.remove_attribute(txn, &"align");
        }),
        ("a paragraph", |txn, roots| {
            roots.body(txn, "e1").remove_range(txn, 0, 1);
        }),
    ];
    for (case, change) in cases {
        let (client, first) = with_inline(&base);
        let second = client.edit(change);
        let mut room = base.room();
        room.run(&first).unwrap();
        assert_eq!(room.run(&second), Ok(BTreeSet::new()), "{case}");
        let again = support::Room::load(&room.snapshot());
        assert_eq!(room.structure(), again.structure(), "{case}");
    }
}

/// What one person writes into a paragraph another person has deleted lands nowhere, and is taken.
#[test]
fn writing_into_a_deleted_paragraph_is_honest() {
    let base = base();
    let writes: [(&str, Change); 4] = [
        ("text", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            run_of(txn, &first).insert(txn, 2, "xx");
        }),
        ("an inline element and a new run", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            first.push_back(txn, XmlElementPrelim::empty("hardBreak"));
            first.push_back(txn, yrs::XmlTextPrelim::new("yy"));
        }),
        ("an attribute", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            first.insert_attribute(txn, "align", "right");
        }),
        ("a mark", |txn, roots| {
            let first = paragraph(txn, &roots.body(txn, "e1"), 0);
            let run = run_of(txn, &first);
            let italic = Attrs::from([("italic".into(), Any::Map(Default::default()))]);
            run.format(txn, 1, 2, italic);
        }),
    ];
    for (case, write) in writes {
        let remover = Client::new(OTHER, &base.bytes);
        let removal = remover.edit(|txn, roots| {
            roots.body(txn, "e1").remove_range(txn, 0, 1);
        });
        let late = base.edit(write);
        let mut room = base.room();
        room.run(&removal).unwrap();
        assert_eq!(room.run(&late), Ok(BTreeSet::new()), "{case}");
        let again = support::Room::load(&room.snapshot());
        assert!(!again.poisoned(), "{case}");
        assert_eq!(room.structure(), again.structure(), "{case}");
    }
}
