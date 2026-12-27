#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The limits of docs/slides.md through the room: at the limit passes, one more is refused, and a
//! stored document past a limit loads, takes what does not raise the count and lets it fall.

mod support;

use achilles_crdt::HandlerViolation;
use achilles_slide_codec::limits::*;
use achilles_slides::{SlidesHandler, reset_steps, steps};
use serde_json::json;
use support::*;
use yrs::{
    Map, MapRef, Text, TransactionMut, XmlElementPrelim, XmlElementRef, XmlFragment, XmlTextPrelim,
};

const NODES: HandlerViolation = HandlerViolation::TooManyNodes;
const TABLE: HandlerViolation = HandlerViolation::TableTooLarge;
const PARAGRAPHS: HandlerViolation = HandlerViolation::TooManyTopLevelBlocks;
const LONG: HandlerViolation = HandlerViolation::TextTooLong;

/// Changes a deck by the `n`th thing of its kind.
type Edit = fn(&mut TransactionMut<'_>, &Roots, usize);

struct Limit {
    name: &'static str,
    max: usize,
    refusal: HandlerViolation,
    /// Takes the deck of `support::deck` to `count` of the counted thing.
    fill: fn(&mut TransactionMut<'_>, &Roots, usize),
    /// One more, named so that no two calls collide.
    add: Edit,
    /// One fewer, for a count of things that are not deleted or of text that can go.
    lower: Option<Edit>,
}

fn id(prefix: &str, n: usize) -> String {
    format!("{prefix}{n}")
}

fn delete(txn: &mut TransactionMut<'_>, map: &MapRef) {
    map.insert(txn, "deleted", true);
}

fn line() -> Entries {
    element_entries("line", false)
}

fn gone(entries: Entries) -> Entries {
    with(entries, "deleted", val(json!(true)))
}

fn page(txn: &mut TransactionMut<'_>, roots: &Roots, id: &str, kind: &str, deleted: bool) {
    let entries = page_entries(kind);
    let entries = if deleted { gone(entries) } else { entries };
    make(txn, &roots.pages, id, entries);
}

fn cell(txn: &mut TransactionMut<'_>, roots: &Roots, table: &str, n: usize) {
    let cells = map_at(txn, &roots.element(txn, "s1", table), "cells");
    make(txn, &cells, &format!("r1:c1:k{n}"), cell_entries());
}

fn track(txn: &mut TransactionMut<'_>, roots: &Roots, axis: &str, n: usize, deleted: bool) {
    let tracks = roots.table(txn, axis);
    let entries = track_entries();
    let entries = if deleted { gone(entries) } else { entries };
    make(txn, &tracks, &id("x", n), entries);
}

fn text_of(txn: &mut TransactionMut<'_>, roots: &Roots) -> yrs::XmlTextRef {
    let body = roots.body(txn, "e1");
    let first = paragraph(txn, &body, 0);
    run_of(txn, &first)
}

/// The deck of `support::deck` has 1 slide, 3 pages, 6 elements, 2 rows, 1 column, 2 cells, 1
/// image and, in `e1`, 1 paragraph of 5 units.
const LIMITS: &[Limit] = &[
    Limit {
        name: "slides not deleted",
        max: MAX_LIVE_SLIDES,
        refusal: NODES,
        fill: |txn, roots, count| {
            for n in 1..count {
                page(txn, roots, &id("f", n), "slide", false);
            }
        },
        add: |txn, roots, n| page(txn, roots, &id("n", n), "slide", false),
        lower: Some(|txn, roots, _| {
            let slide = roots.page(txn, "f1");
            delete(txn, &slide);
        }),
    },
    Limit {
        name: "pages stored",
        max: MAX_PAGES,
        refusal: NODES,
        fill: |txn, roots, count| {
            for n in 3..count {
                page(txn, roots, &id("f", n), "slide", true);
            }
        },
        add: |txn, roots, n| page(txn, roots, &id("n", n), "slide", true),
        lower: None,
    },
    Limit {
        name: "masters stored",
        max: MAX_MASTERS,
        refusal: NODES,
        fill: |txn, roots, count| {
            for n in 1..count {
                page(txn, roots, &id("f", n), "master", false);
            }
        },
        add: |txn, roots, n| page(txn, roots, &id("n", n), "master", true),
        lower: None,
    },
    Limit {
        name: "layouts stored",
        max: MAX_LAYOUTS,
        refusal: NODES,
        fill: |txn, roots, count| {
            for n in 1..count {
                page(txn, roots, &id("f", n), "layout", false);
            }
        },
        add: |txn, roots, n| page(txn, roots, &id("n", n), "layout", true),
        lower: None,
    },
    Limit {
        name: "elements not deleted on a page",
        max: MAX_LIVE_PAGE_ELEMENTS,
        refusal: NODES,
        fill: |txn, roots, count| {
            let elements = roots.elements(txn, "s1");
            for n in 6..count {
                make(txn, &elements, &id("f", n), line());
            }
        },
        add: |txn, roots, n| {
            let elements = roots.elements(txn, "s1");
            make(txn, &elements, &id("n", n), line());
        },
        lower: Some(|txn, roots, _| {
            let element = roots.element(txn, "s1", "e1");
            delete(txn, &element);
        }),
    },
    Limit {
        name: "elements stored",
        max: MAX_ELEMENTS,
        refusal: NODES,
        fill: |txn, roots, count| {
            let elements = roots.elements(txn, "s1");
            for n in 6..count {
                make(txn, &elements, &id("f", n), gone(line()));
            }
        },
        add: |txn, roots, n| {
            let elements = roots.elements(txn, "l1");
            make(txn, &elements, &id("n", n), gone(line()));
        },
        lower: None,
    },
    Limit {
        name: "rows not deleted in a table",
        max: MAX_LIVE_ROWS,
        refusal: TABLE,
        fill: |txn, roots, count| {
            for n in 2..count {
                track(txn, roots, "rows", n, false);
            }
        },
        add: |txn, roots, n| track(txn, roots, "rows", 100_000 + n, false),
        lower: Some(|txn, roots, _| {
            let row = map_at(txn, &roots.table(txn, "rows"), "r2");
            delete(txn, &row);
        }),
    },
    Limit {
        name: "columns not deleted in a table",
        max: MAX_LIVE_COLS,
        refusal: TABLE,
        fill: |txn, roots, count| {
            for n in 1..count {
                track(txn, roots, "cols", n, false);
            }
        },
        add: |txn, roots, n| track(txn, roots, "cols", 100_000 + n, false),
        lower: Some(|txn, roots, _| {
            let col = map_at(txn, &roots.table(txn, "cols"), "c1");
            delete(txn, &col);
        }),
    },
    Limit {
        name: "rows stored in a table",
        max: MAX_ROWS,
        refusal: TABLE,
        fill: |txn, roots, count| {
            for n in 2..count {
                track(txn, roots, "rows", n, true);
            }
        },
        add: |txn, roots, n| track(txn, roots, "rows", 100_000 + n, true),
        lower: None,
    },
    Limit {
        name: "columns stored in a table",
        max: MAX_COLS,
        refusal: TABLE,
        fill: |txn, roots, count| {
            for n in 1..count {
                track(txn, roots, "cols", n, true);
            }
        },
        add: |txn, roots, n| track(txn, roots, "cols", 100_000 + n, true),
        lower: None,
    },
    Limit {
        name: "cells stored in a table",
        max: MAX_TABLE_CELLS,
        refusal: TABLE,
        fill: |txn, roots, count| {
            for n in 2..count {
                cell(txn, roots, "t1", n);
            }
        },
        add: |txn, roots, n| cell(txn, roots, "t1", 100_000 + n),
        lower: None,
    },
    Limit {
        name: "cells stored in a deck",
        max: MAX_DECK_CELLS,
        refusal: NODES,
        fill: |txn, roots, count| {
            // Full tables, then the rest in one more, so that no table reaches its own limit.
            let elements = roots.elements(txn, "s1");
            let mut left = count - 2;
            for table in 2.. {
                let name = id("t", table);
                make(txn, &elements, &name, element_entries("table", false));
                let here = left.min(MAX_TABLE_CELLS - 1);
                for n in 0..here {
                    cell(txn, roots, &name, n);
                }
                left -= here;
                if left == 0 {
                    break;
                }
            }
        },
        add: |txn, roots, n| cell(txn, roots, "t1", 100_000 + n),
        lower: None,
    },
    Limit {
        name: "images",
        max: MAX_IMAGES,
        refusal: NODES,
        fill: |txn, roots, count| {
            for n in 1..count {
                roots.images.insert(txn, id("f", n), any(&picture(1)));
            }
        },
        add: |txn, roots, n| {
            roots.images.insert(txn, id("n", n), any(&picture(1)));
        },
        lower: None,
    },
    Limit {
        name: "paragraphs in a body",
        max: MAX_BODY_PARAGRAPHS,
        refusal: PARAGRAPHS,
        fill: |txn, roots, count| {
            let body = roots.body(txn, "e1");
            for _ in 1..count {
                add_paragraph(txn, &body);
            }
        },
        add: |txn, roots, _| {
            let body = roots.body(txn, "e1");
            add_paragraph(txn, &body);
        },
        lower: Some(|txn, roots, _| {
            let body = roots.body(txn, "e1");
            body.remove(txn, 0);
        }),
    },
    Limit {
        name: "UTF-16 units in a body",
        max: MAX_BODY_UTF16,
        refusal: LONG,
        // Half in a second paragraph: the units are those of the body. The emoji is two units.
        fill: |txn, roots, count| {
            let body = roots.body(txn, "e1");
            let second = add_paragraph(txn, &body);
            let rest = count - 5 - 2;
            let text = format!("\u{1f600}{}", "a".repeat(rest));
            second.push_back(txn, XmlTextPrelim::new(text));
        },
        add: |txn, roots, _| {
            let text = text_of(txn, roots);
            text.insert(txn, 0, "x");
        },
        lower: Some(|txn, roots, _| {
            let text = text_of(txn, roots);
            text.remove_range(txn, 0, 1);
        }),
    },
    Limit {
        name: "UTF-16 units in a body, by hard breaks",
        max: MAX_BODY_UTF16,
        refusal: LONG,
        fill: |txn, roots, count| {
            let body = roots.body(txn, "e1");
            let second = add_paragraph(txn, &body);
            // At the front, so that building the deck does not walk the paragraph each time.
            for _ in 5..count {
                second.push_front(txn, XmlElementPrelim::empty("hardBreak"));
            }
        },
        add: |txn, roots, _| {
            let body = roots.body(txn, "e1");
            let second = paragraph(txn, &body, 1);
            second.push_front(txn, XmlElementPrelim::empty("hardBreak"));
        },
        lower: Some(|txn, roots, _| {
            let body = roots.body(txn, "e1");
            paragraph(txn, &body, 1).remove_range(txn, 0, 1);
        }),
    },
    Limit {
        name: "UTF-16 units in a body, by empty texts",
        max: MAX_BODY_UTF16,
        refusal: LONG,
        fill: |txn, roots, count| {
            let body = roots.body(txn, "e1");
            let second = add_paragraph(txn, &body);
            second.push_back(txn, XmlTextPrelim::new("a".repeat(count - 5)));
        },
        add: |txn, roots, _| {
            let body = roots.body(txn, "e1");
            let line = add_paragraph(txn, &body);
            line.push_back(txn, XmlTextPrelim::new(""));
        },
        lower: Some(|txn, roots, _| {
            let text = text_of(txn, roots);
            text.remove_range(txn, 0, 1);
        }),
    },
];

fn stored(limit: &Limit, count: usize) -> Vec<u8> {
    let server = Client::new(SERVER, &deck());
    server.edit(|txn, roots| (limit.fill)(txn, roots, count));
    support::state_of(&server.doc)
}

fn probe(client: &Client) -> Vec<u8> {
    client.edit(|txn, roots| {
        let slide = roots.page(txn, "s1");
        slide.insert(txn, "name", "After");
    })
}

#[test]
fn every_limit_is_reached_and_not_passed() {
    for limit in LIMITS {
        let name = limit.name;
        let bytes = stored(limit, limit.max - 1);
        let client = Client::new(CLIENT, &bytes);
        let mut room = Room::load(&bytes);

        let reach = client.edit(|txn, roots| (limit.add)(txn, roots, 0));
        assert_eq!(room.run(&reach).err(), None, "{name}: at the limit");
        let full = room.snapshot();
        let over = client.edit(|txn, roots| (limit.add)(txn, roots, 1));
        assert_eq!(room.run(&over), Err(limit.refusal), "{name}: one more");
        assert!(room.poisoned(), "{name}: the room is built again");
        let again = Room::load(&full);
        assert!(!again.poisoned(), "{name}: what was taken loads");
    }
}

#[test]
fn a_document_past_a_limit_loads_and_may_fall() {
    for limit in LIMITS {
        let name = limit.name;
        let bytes = stored(limit, limit.max + 1);
        let client = Client::new(CLIENT, &bytes);
        let mut room = Room::load(&bytes);
        assert!(!room.poisoned(), "{name}: loads");

        assert_eq!(room.run(&probe(&client)).err(), None, "{name}: stays");
        if let Some(lower) = limit.lower {
            let fall = client.edit(|txn, roots| lower(txn, roots, 0));
            assert_eq!(room.run(&fall).err(), None, "{name}: falls");
        }
        let rise = client.edit(|txn, roots| (limit.add)(txn, roots, 0));
        assert_eq!(room.run(&rise), Err(limit.refusal), "{name}: rises");
    }
}

/// A count of things that are not deleted follows the key both ways, however it is changed.
#[test]
fn a_thing_counts_again_when_it_is_no_longer_deleted() {
    let limit = &LIMITS[4];
    let bytes = stored(limit, limit.max);
    let client = Client::new(CLIENT, &bytes);
    let mut room = Room::load(&bytes);
    let e1 = |txn: &mut TransactionMut<'_>, roots: &Roots| roots.element(txn, "s1", "e1");

    let fall = client.edit(|txn, roots| {
        let element = e1(txn, roots);
        delete(txn, &element);
    });
    assert_eq!(room.run(&fall).err(), None);
    let filled = client.edit(|txn, roots| (limit.add)(txn, roots, 0));
    assert_eq!(room.run(&filled).err(), None, "its place is free");
    let back = client.edit(|txn, roots| {
        let element = e1(txn, roots);
        element.remove(txn, "deleted");
    });
    assert_eq!(room.run(&back), Err(NODES), "back past the limit");
}

/// Two people delete one thing at once: it leaves one place free, not two.
#[test]
fn a_thing_deleted_twice_frees_one_place() {
    let limit = &LIMITS[4];
    let bytes = stored(limit, limit.max);
    let (one, two) = (Client::new(CLIENT, &bytes), Client::new(OTHER, &bytes));
    let mut room = Room::load(&bytes);
    let fall = |client: &Client| {
        client.edit(|txn, roots| {
            let element = roots.element(txn, "s1", "e1");
            delete(txn, &element);
        })
    };
    let (first, second) = (fall(&one), fall(&two));
    assert_eq!(room.run(&first).err(), None);
    assert_eq!(room.run(&second).err(), None);
    let filled = one.edit(|txn, roots| (limit.add)(txn, roots, 0));
    assert_eq!(room.run(&filled).err(), None);
    let over = one.edit(|txn, roots| (limit.add)(txn, roots, 1));
    assert_eq!(room.run(&over), Err(NODES));
}

#[test]
fn the_blocks_have_a_limit() {
    let bytes = deck();
    let doc = Room::load(&bytes).doc;
    let handler = SlidesHandler::with_block_limits(200, 1);
    let state = achilles_crdt::CrdtAssetHandler::room_state(&handler, &doc);
    let mut room = Room {
        handler,
        doc,
        state,
    };
    let client = Client::new(CLIENT, &bytes);
    let many = client.edit(|txn, roots| {
        let body = roots.body(txn, "e1");
        for _ in 0..200 {
            add_paragraph(txn, &body);
        }
    });
    assert_eq!(room.run(&many), Err(NODES));
}

/// What a count costs follows what the update touched, not what is stored.
#[test]
fn a_small_edit_of_a_large_deck_reads_little() {
    let limit = &LIMITS[5];
    let small = deck();
    let large = stored(limit, limit.max);
    let read = |bytes: &[u8]| {
        let client = Client::new(CLIENT, bytes);
        let mut room = Room::load(bytes);
        let update = client.edit(|txn, roots| {
            let text = text_of(txn, roots);
            text.insert(txn, 0, "x");
        });
        reset_steps();
        assert_eq!(room.run(&update).err(), None);
        steps()
    };
    assert!(read(&small) > 0);
    assert_eq!(read(&large), read(&small));
}

/// A letter typed before "Hello" in `e1`, and what the room read to take it.
fn read_by_a_letter(room: &mut Room, client: &Client) -> usize {
    let update = client.edit(|txn, roots| {
        let text = text_of(txn, roots);
        text.insert(txn, 0, "x");
    });
    reset_steps();
    assert_eq!(room.run(&update).err(), None);
    steps()
}

fn push_breaks(txn: &mut TransactionMut<'_>, line: &XmlElementRef, count: usize) {
    for _ in 0..count {
        line.push_front(txn, XmlElementPrelim::empty("hardBreak"));
    }
}

#[test]
fn a_letter_reads_as_little_in_a_long_paragraph() {
    let stored = |breaks: usize| {
        let server = Client::new(SERVER, &deck());
        server.edit(|txn, roots| {
            let line = paragraph(txn, &roots.body(txn, "e1"), 0);
            push_breaks(txn, &line, breaks);
        });
        support::state_of(&server.doc)
    };
    let read = |bytes: &[u8]| read_by_a_letter(&mut Room::load(bytes), &Client::new(CLIENT, bytes));
    let short = read(&deck());
    assert!(short > 0);
    assert_eq!(read(&stored(MAX_BODY_UTF16 - 10)), short, "full of breaks");

    let client = Client::new(CLIENT, &deck());
    let mut room = Room::load(&deck());
    let made = client.edit(|txn, roots| {
        let line = paragraph(txn, &roots.body(txn, "e1"), 0);
        push_breaks(txn, &line, 5_000);
    });
    assert_eq!(room.run(&made).err(), None);
    let deleted = client.edit(|txn, roots| {
        let line = paragraph(txn, &roots.body(txn, "e1"), 0);
        line.remove_range(txn, 0, 5_000);
    });
    assert_eq!(room.run(&deleted).err(), None);
    assert_eq!(
        read_by_a_letter(&mut room, &client),
        short,
        "breaks deleted"
    );
}

/// The paragraph is made by a client of a higher id than the one that fills it, so the ids of
/// its children come before its own.
#[test]
fn a_deleted_paragraph_gives_all_its_units_back() {
    let (maker, filler) = (Client::new(OTHER, &deck()), Client::new(CLIENT, &deck()));
    let mut room = Room::load(&deck());
    let mut send = |update: Vec<u8>| {
        assert_eq!(room.run(&update).err(), None);
        update
    };
    let made = send(maker.edit(|txn, roots| {
        add_paragraph(txn, &roots.body(txn, "e1"));
    }));
    filler.receive(&made);
    send(filler.edit(|txn, roots| {
        let line = paragraph(txn, &roots.body(txn, "e1"), 1);
        line.push_back(txn, XmlTextPrelim::new("a".repeat(100)));
        push_breaks(txn, &line, 3);
    }));

    // One update with a new text in the paragraph and the delete of the paragraph.
    let written = filler.edit(|txn, roots| {
        let line = paragraph(txn, &roots.body(txn, "e1"), 1);
        line.push_back(txn, XmlTextPrelim::new("new"));
    });
    let removed = filler.edit(|txn, roots| roots.body(txn, "e1").remove_range(txn, 1, 1));
    send(yrs::merge_updates_v1([written, removed]).unwrap());

    send(filler.edit(|txn, roots| {
        let line = add_paragraph(txn, &roots.body(txn, "e1"));
        line.push_back(txn, XmlTextPrelim::new("a".repeat(MAX_BODY_UTF16 - 5)));
    }));
    assert_eq!(room.counts(), Room::load(&room.snapshot()).counts());
    let over = filler.edit(|txn, roots| {
        let text = text_of(txn, roots);
        text.insert(txn, 0, "x");
    });
    assert_eq!(room.run(&over), Err(LONG));
}

#[test]
fn two_limits_passed_at_once_give_one_refusal() {
    let server = Client::new(SERVER, &deck());
    server.edit(|txn, roots| {
        let body = roots.body(txn, "e1");
        let text = text_of(txn, roots);
        text.insert(txn, 0, &"a".repeat(MAX_BODY_UTF16 - 5));
        for _ in 1..MAX_BODY_PARAGRAPHS {
            add_paragraph(txn, &body);
        }
    });
    // The empty paragraphs hold no units, so the body is at both limits.
    let bytes = support::state_of(&server.doc);
    let update = Client::new(CLIENT, &bytes).edit(|txn, roots| {
        let line = add_paragraph(txn, &roots.body(txn, "e1"));
        line.push_back(txn, XmlTextPrelim::new("x"));
    });
    for _ in 0..16 {
        assert_eq!(Room::load(&bytes).run(&update), Err(PARAGRAPHS));
    }
}

/// A row or a column with a cell for every crossing that is there (W6), one transaction each.
fn grow(client: &Client, axis: &'static str, n: usize) -> Vec<u8> {
    client.edit(|txn, roots| {
        let new = format!("{axis}{}x{n}", client.doc.client_id().get());
        let other = if axis == "rows" { "cols" } else { "rows" };
        let others: Vec<String> = roots
            .table(txn, other)
            .keys(txn)
            .map(str::to_owned)
            .collect();
        make(txn, &roots.table(txn, axis), &new, track_entries());
        let cells = roots.table(txn, "cells");
        for at in others {
            let crossing = match axis {
                "rows" => format!("{new}:{at}:n"),
                _ => format!("{at}:{new}:n"),
            };
            make(txn, &cells, &crossing, cell_entries());
        }
    })
}

#[test]
fn a_table_is_filled_to_its_limits() {
    let client = Client::new(CLIENT, &deck());
    let mut room = Room::load(&deck());
    for n in 2..MAX_LIVE_ROWS {
        let row = grow(&client, "rows", n);
        assert_eq!(room.run(&row).err(), None, "row {n}");
    }
    for n in 1..MAX_LIVE_COLS {
        let col = grow(&client, "cols", n);
        assert_eq!(room.run(&col).err(), None, "column {n}");
    }
    assert!(!Room::load(&room.snapshot()).poisoned());
    let one_more = grow(&client, "rows", MAX_LIVE_ROWS);
    assert_eq!(room.run(&one_more), Err(TABLE));
}

#[test]
fn two_people_offline_each_add_half_of_the_room_left() {
    let bytes = deck();
    let (one, two) = (Client::new(CLIENT, &bytes), Client::new(OTHER, &bytes));
    let half = (MAX_LIVE_ROWS - 2) / 2;
    let offline =
        |client: &Client| -> Vec<Vec<u8>> { (0..half).map(|n| grow(client, "rows", n)).collect() };
    let (first, second) = (offline(&one), offline(&two));
    let mut room = Room::load(&bytes);
    for update in first.iter().chain(&second) {
        assert_eq!(room.run(update).err(), None);
    }
}
