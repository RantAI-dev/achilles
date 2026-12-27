#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Three people work on one deck with undo, by the writing rules W1 to W10 of docs/slides.md. Their
//! updates reach the room late and mixed with each other's, and reach the others later still. The
//! room refuses none, and built again from what it then stores it holds the same structure.

mod support;

use std::collections::VecDeque;

use serde_json::{Value, json};
use support::{
    Client, EDIT, Entries, Room, Roots, any, body_at, cell_entries, deck, element_entries, make,
    map_at, page_entries, paragraph, picture, run_of, track_entries, val, with,
};
use yrs::types::Attrs;
use yrs::undo::{Options as UndoOptions, UndoManager};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Map, MapRef, Out, ReadTxn, Text, Transact, TransactionMut, Xml, XmlElementPrelim,
    XmlElementRef, XmlFragment, XmlFragmentRef, XmlOut,
};

/// The origin of new structure, which undo leaves alone (W1).
const MAKE: &str = "make";
const SEEDS: u64 = 60;
const STEPS: u32 = 400;

struct Rng(u64);

impl Rng {
    fn below(&mut self, limit: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        u32::try_from(self.0 % u64::from(limit.max(1))).unwrap()
    }

    fn of<'a, T>(&mut self, items: &'a [T]) -> Option<&'a T> {
        items.get(self.below(u32::try_from(items.len()).unwrap()) as usize)
    }

    fn position(&mut self) -> String {
        let letter = |n: u32| char::from(b'a' + u8::try_from(n).unwrap());
        [letter(self.below(26)), letter(self.below(26))]
            .iter()
            .collect()
    }
}

// ---- What a person sees

fn keys(txn: &impl ReadTxn, map: &MapRef) -> Vec<String> {
    let mut keys: Vec<String> = map.keys(txn).map(str::to_owned).collect();
    keys.sort_unstable();
    keys
}

fn text_at(txn: &impl ReadTxn, map: &MapRef, key: &str) -> String {
    match map.get(txn, key) {
        Some(Out::Any(Any::String(text))) => text.to_string(),
        _ => String::new(),
    }
}

fn things(txn: &impl ReadTxn, map: &MapRef) -> Vec<MapRef> {
    let ids = keys(txn, map);
    ids.iter().map(|id| map_at(txn, map, id)).collect()
}

fn pages(txn: &impl ReadTxn, roots: &Roots) -> Vec<MapRef> {
    things(txn, &roots.pages)
}

fn slides(txn: &impl ReadTxn, roots: &Roots) -> Vec<MapRef> {
    let mut pages = pages(txn, roots);
    pages.retain(|page| text_at(txn, page, "type") == "slide");
    pages
}

fn elements(txn: &impl ReadTxn, roots: &Roots) -> Vec<MapRef> {
    let pages = pages(txn, roots);
    pages
        .iter()
        .flat_map(|page| things(txn, &map_at(txn, page, "elements")))
        .collect()
}

fn tables(txn: &impl ReadTxn, roots: &Roots) -> Vec<MapRef> {
    let mut elements = elements(txn, roots);
    elements.retain(|element| text_at(txn, element, "kind") == "table");
    elements
}

fn bodies(txn: &impl ReadTxn, roots: &Roots) -> Vec<XmlFragmentRef> {
    let mut bodies = Vec::new();
    for page in slides(txn, roots) {
        bodies.push(body_at(txn, &page, "notes"));
    }
    for element in elements(txn, roots) {
        match text_at(txn, &element, "kind").as_str() {
            "text" | "shape" => bodies.push(body_at(txn, &element, "body")),
            "table" => {
                for cell in things(txn, &map_at(txn, &element, "cells")) {
                    bodies.push(body_at(txn, &cell, "body"));
                }
            }
            _ => {}
        }
    }
    bodies
}

/// The row and column a cell key stands for.
fn crossing(cell: &str) -> &str {
    cell.rsplit_once(':').map_or(cell, |(at, _)| at)
}

/// The cells of a stored deck that share their crossing with an earlier one.
fn shared_cells(stored: &[u8]) -> u32 {
    let reader = Client::new(200, stored);
    let txn = reader.doc.transact();
    let mut shared = 0;
    for table in tables(&txn, &reader.roots) {
        let cells = keys(&txn, &map_at(&txn, &table, "cells"));
        let mut at: Vec<&str> = cells.iter().map(|cell| crossing(cell)).collect();
        at.sort_unstable();
        let all = at.len();
        at.dedup();
        shared += u32::try_from(all - at.len()).unwrap();
    }
    shared
}

// ---- What a person does

struct Person {
    client: Client,
    undo: UndoManager<()>,
    /// Updates made and not yet at the room.
    outbox: VecDeque<Vec<u8>>,
    /// How many updates of the room have arrived here.
    seen: usize,
    made: u32,
}

impl Person {
    fn new(id: u64, stored: &[u8]) -> Self {
        let client = Client::new(id, stored);
        let mut undo = UndoManager::<()>::with_options(UndoOptions {
            capture_timeout_millis: 0,
            ..UndoOptions::default()
        });
        undo.expand_scope(&client.doc, &client.roots.settings);
        undo.expand_scope(&client.doc, &client.roots.images);
        undo.expand_scope(&client.doc, &client.roots.pages);
        undo.include_origin(EDIT);
        Self {
            client,
            undo,
            outbox: VecDeque::new(),
            seen: 0,
            made: 0,
        }
    }

    fn queue(&mut self, update: Vec<u8>) {
        if update != [0, 0] {
            self.outbox.push_back(update);
        }
    }

    fn id(&mut self) -> String {
        self.made += 1;
        format!("{}x{}", self.client.doc.client_id().get(), self.made)
    }

    fn edit(&mut self, change: impl FnOnce(&mut TransactionMut<'_>, &Roots)) {
        let update = self.client.edit(change);
        self.queue(update);
    }

    /// W1: make it whole and hidden, outside what undo tracks, then show it.
    fn make_hidden(
        &mut self,
        parent: impl FnOnce(&mut TransactionMut<'_>, &Roots) -> Option<(MapRef, String, Entries)>,
    ) {
        let mut made = None;
        let update = self.client.transact(MAKE, |txn, roots| {
            if let Some((parent, id, entries)) = parent(txn, roots) {
                let entries = with(entries, "deleted", val(json!(true)));
                made = Some(make(txn, &parent, &id, entries));
            }
        });
        self.queue(update);
        if let Some(thing) = made {
            self.edit(|txn, _| {
                thing.remove(txn, "deleted");
            });
        }
    }

    fn new_slide(&mut self, rng: &mut Rng) {
        let (id, pos) = (self.id(), rng.position());
        self.make_hidden(|_, roots| {
            let entries = with(page_entries("slide"), "pos", val(json!(pos)));
            Some((roots.pages.clone(), id, entries))
        });
    }

    fn new_element(&mut self, rng: &mut Rng) {
        let kind = ["text", "shape", "line", "image", "table"][rng.below(5) as usize];
        let holder = kind != "line" && rng.below(5) == 0;
        let id = self.id();
        let mut entries = with(
            element_entries(kind, holder),
            "pos",
            val(json!(rng.position())),
        );
        if kind == "image" && !holder && rng.below(2) == 0 {
            // W8 and W1: the entry is complete at once and has no `deleted`.
            let entry = self.id();
            let update = self.client.transact(MAKE, |txn, roots| {
                roots.images.insert(txn, entry.as_str(), any(&picture(3)));
            });
            self.queue(update);
            entries = with(entries, "image", val(json!(entry)));
        }
        self.make_hidden(|txn, roots| {
            let slide = rng.of(&slides(txn, roots))?.clone();
            Some((map_at(txn, &slide, "elements"), id, entries))
        });
    }

    /// W6: a new row or column brings a cell for every crossing that is not deleted.
    fn new_track(&mut self, rng: &mut Rng) {
        let (id, nonce) = (self.id(), self.id());
        let (side, other) = if rng.below(2) == 0 {
            ("rows", "cols")
        } else {
            ("cols", "rows")
        };
        let pos = rng.position();
        let mut made = None;
        let update = self.client.transact(MAKE, |txn, roots| {
            let Some(table) = rng.of(&tables(txn, roots)).cloned() else {
                return;
            };
            let entries = with(track_entries(), "pos", val(json!(pos)));
            let entries = with(entries, "deleted", val(json!(true)));
            made = Some(make(txn, &map_at(txn, &table, side), &id, entries));
            let across = map_at(txn, &table, other);
            let cells = map_at(txn, &table, "cells");
            for at in keys(txn, &across) {
                if map_at(txn, &across, &at).get(txn, "deleted").is_none() {
                    let key = if side == "rows" {
                        format!("{id}:{at}:{nonce}")
                    } else {
                        format!("{at}:{id}:{nonce}")
                    };
                    make(txn, &cells, &key, cell_entries());
                }
            }
        });
        self.queue(update);
        if let Some(track) = made {
            self.edit(|txn, _| {
                track.remove(txn, "deleted");
            });
        }
    }

    /// W7: the frame is written once, with `rot` and `flip` where the element had none of its own.
    fn move_element(&mut self, rng: &mut Rng) {
        let frame = json!([
            rng.below(1000),
            rng.below(1000),
            rng.below(1000),
            rng.below(1000)
        ]);
        let turn = rng.below(21_600_000);
        self.edit(|txn, roots| {
            let Some(element) = rng.of(&elements(txn, roots)).cloned() else {
                return;
            };
            element.insert(txn, "frame", any(&frame));
            if text_at(txn, &element, "kind") != "table" {
                element.insert(txn, "rot", any(&json!(turn)));
            }
        });
    }

    /// An optional key of an element or a slide is set, or removed again.
    fn style(&mut self, rng: &mut Rng) {
        let slide = rng.below(2) == 0;
        let remove = rng.below(3) == 0;
        self.edit(|txn, roots| {
            let (targets, values): (Vec<MapRef>, Vec<(&str, Value)>) = if slide {
                (
                    slides(txn, roots),
                    vec![
                        ("name", json!("Plan")),
                        ("hidden", json!(true)),
                        ("bg", json!({"type": "none"})),
                        ("transition", json!({"type": "fade", "ms": 500})),
                    ],
                )
            } else {
                (
                    elements(txn, roots),
                    vec![
                        ("name", json!("Box")),
                        ("alt", json!("A box\nwith two lines")),
                        ("group", json!("g1")),
                    ],
                )
            };
            let (Some(target), Some((key, value))) = (rng.of(&targets), rng.of(&values)) else {
                return;
            };
            if remove {
                target.remove(txn, key);
            } else {
                target.insert(txn, *key, any(value));
            }
        });
    }

    /// W6: a format or a merge of a crossing is set on its cell of the lowest key, and clearing
    /// it deletes the key from every cell there.
    fn style_cell(&mut self, rng: &mut Rng) {
        let remove = rng.below(3) == 0;
        let (key, value) = match rng.below(3) {
            0 => ("fill", json!({"type": "none"})),
            1 => ("spanTo", json!(["r1", "c1"])),
            _ => ("vAlign", json!("middle")),
        };
        self.edit(|txn, roots| {
            let Some(table) = rng.of(&tables(txn, roots)).cloned() else {
                return;
            };
            let cells = map_at(txn, &table, "cells");
            let all = keys(txn, &cells);
            let Some(one) = rng.of(&all) else {
                return;
            };
            let there: Vec<MapRef> = all
                .iter()
                .filter(|cell| crossing(cell) == crossing(one))
                .map(|cell| map_at(txn, &cells, cell))
                .collect();
            if remove {
                for cell in &there {
                    cell.remove(txn, key);
                }
            } else if let Some(lowest) = there.first() {
                lowest.insert(txn, key, any(&value));
            }
        });
    }

    /// W6 and W1: a missing cell is made, whole and without `deleted`, before a person types.
    fn missing_cell(&mut self) {
        let nonce = self.id();
        let update = self.client.transact(MAKE, |txn, roots| {
            for table in tables(txn, roots) {
                let cells = map_at(txn, &table, "cells");
                let taken = keys(txn, &cells);
                for row in keys(txn, &map_at(txn, &table, "rows")) {
                    for col in keys(txn, &map_at(txn, &table, "cols")) {
                        let at = format!("{row}:{col}");
                        if !taken.iter().any(|cell| crossing(cell) == at) {
                            make(txn, &cells, &format!("{at}:{nonce}"), cell_entries());
                            return;
                        }
                    }
                }
            }
        });
        self.queue(update);
    }

    /// W2: a thing is deleted by setting `deleted`, and comes back without it.
    fn hide_or_show(&mut self, rng: &mut Rng) {
        let what = rng.below(3);
        let show = rng.below(2) == 0;
        self.edit(|txn, roots| {
            let targets = match what {
                0 => elements(txn, roots),
                1 => slides(txn, roots),
                _ => {
                    let side = if rng.below(2) == 0 { "rows" } else { "cols" };
                    let tables = tables(txn, roots);
                    tables
                        .iter()
                        .flat_map(|table| things(txn, &map_at(txn, table, side)))
                        .collect()
                }
            };
            let Some(target) = rng.of(&targets) else {
                return;
            };
            if show {
                target.remove(txn, "deleted");
            } else {
                target.insert(txn, "deleted", true);
            }
        });
    }

    fn reorder(&mut self, rng: &mut Rng) {
        let pos = rng.position();
        self.edit(|txn, roots| {
            let mut targets = elements(txn, roots);
            targets.extend(slides(txn, roots));
            if let Some(target) = rng.of(&targets) {
                target.insert(txn, "pos", pos.as_str());
            }
        });
    }

    /// One change inside a paragraph of some body, as an editor makes it.
    fn write(&mut self, rng: &mut Rng) {
        let what = rng.below(10);
        self.edit(|txn, roots| {
            let Some(body) = rng.of(&bodies(txn, roots)).cloned() else {
                return;
            };
            if body.len(txn) == 0 {
                body.push_back(txn, XmlElementPrelim::empty("paragraph"));
            }
            let at = rng.below(body.len(txn));
            let line = paragraph(txn, &body, at);
            match what {
                0..=2 => type_into(txn, &line, rng),
                3 => split(txn, &body, at, &line),
                4 => {
                    if body.len(txn) > 1 {
                        body.remove_range(txn, at, 1);
                    }
                }
                5 => erase(txn, &line, rng),
                6 => mark(txn, &line, rng),
                7 => {
                    if rng.below(3) == 0 {
                        line.remove_attribute(txn, &"align");
                    } else {
                        line.insert_attribute(txn, "align", "center");
                    }
                }
                8 => {
                    let name = ["hardBreak", "slideNumber"][rng.below(2) as usize];
                    let at = rng.below(line.len(txn) + 1);
                    line.insert(txn, at, XmlElementPrelim::empty(name));
                }
                _ => {
                    if line.len(txn) > 0 {
                        let at = rng.below(line.len(txn));
                        line.remove_range(txn, at, 1);
                    }
                }
            }
        });
    }

    fn step_back(&mut self, forward: bool) -> bool {
        if forward {
            self.undo.redo_blocking();
        } else {
            self.undo.undo_blocking();
        }
        let sent = self.client.drain();
        let any = !sent.is_empty();
        sent.into_iter().for_each(|update| self.queue(update));
        any
    }
}

fn type_into(txn: &mut TransactionMut<'_>, line: &XmlElementRef, rng: &mut Rng) {
    let run = run_of(txn, line);
    let at = rng.below(run.len(txn) + 1);
    run.insert(txn, at, ["a", "word ", "é", "🙂"][rng.below(4) as usize]);
}

/// W10: the paragraph made by a line break takes the attributes of the one before it.
fn split(txn: &mut TransactionMut<'_>, body: &XmlFragmentRef, at: u32, line: &XmlElementRef) {
    let next = body.insert(txn, at + 1, XmlElementPrelim::empty("paragraph"));
    if let Some(Out::Any(align)) = line.get_attribute(txn, "align") {
        next.insert_attribute(txn, "align", align);
    }
}

/// The runs of a paragraph that have text.
fn runs(txn: &impl ReadTxn, line: &XmlElementRef) -> Vec<yrs::XmlTextRef> {
    (0..line.len(txn))
        .filter_map(|i| match line.get(txn, i) {
            Some(XmlOut::Text(run)) if run.len(txn) > 0 => Some(run),
            _ => None,
        })
        .collect()
}

fn erase(txn: &mut TransactionMut<'_>, line: &XmlElementRef, rng: &mut Rng) {
    let runs = runs(txn, line);
    if let Some(run) = rng.of(&runs) {
        // A whole run, so that no character of two code units is cut in half.
        let len = run.len(txn);
        run.remove_range(txn, 0, len);
    }
}

fn mark(txn: &mut TransactionMut<'_>, line: &XmlElementRef, rng: &mut Rng) {
    let runs = runs(txn, line);
    let Some(run) = rng.of(&runs) else {
        return;
    };
    let (key, value) = match rng.below(3) {
        0 => ("bold", json!({})),
        1 => ("size", json!({"value": 2400})),
        _ => ("link", json!({"href": "https://example.com"})),
    };
    let value = if rng.below(3) == 0 {
        Any::Null
    } else {
        any(&value)
    };
    let len = run.len(txn);
    run.format(txn, 0, len, Attrs::from([(key.into(), value)]));
}

// ---- A session

#[derive(Debug, Default)]
struct Tally {
    taken: u32,
    undone: u32,
    shared_cells: u32,
}

fn session(seed: u64, stored: &[u8], tally: &mut Tally) {
    let mut rng = Rng(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
    let mut room = Room::load(stored);
    let mut log: Vec<Vec<u8>> = Vec::new();
    let mut people: Vec<Person> = (101..104).map(|id| Person::new(id, stored)).collect();

    let send = |room: &mut Room, log: &mut Vec<Vec<u8>>, person: &mut Person, step: u32| {
        if let Some(update) = person.outbox.pop_front() {
            if let Err(violation) = room.run(&update) {
                let sent = yrs::Update::decode_v1(&update);
                panic!("seed {seed}, step {step}: {violation:?} for {sent:?}");
            }
            log.push(update);
        }
    };

    for step in 0..STEPS {
        let who = rng.below(3) as usize;
        let what = rng.below(100);
        let person = &mut people[who];
        match what {
            0..=4 => person.new_slide(&mut rng),
            5..=11 => person.new_element(&mut rng),
            12..=14 => person.new_track(&mut rng),
            15..=16 => person.missing_cell(),
            17..=18 => person.move_element(&mut rng),
            19..=21 => person.style(&mut rng),
            22..=23 => person.style_cell(&mut rng),
            24..=28 => person.hide_or_show(&mut rng),
            29..=30 => person.reorder(&mut rng),
            31..=50 => person.write(&mut rng),
            51..=58 => tally.undone += u32::from(person.step_back(false)),
            59..=61 => tally.undone += u32::from(person.step_back(true)),
            62..=81 => send(&mut room, &mut log, person, step),
            _ => {
                // Several at once: a person who was away catches up.
                for _ in 0..=rng.below(6) {
                    if let Some(update) = log.get(person.seen) {
                        person.client.receive(update);
                        person.seen += 1;
                    }
                }
            }
        }
    }
    for person in &mut people {
        while !person.outbox.is_empty() {
            send(&mut room, &mut log, person, STEPS);
        }
    }
    tally.taken += u32::try_from(log.len()).unwrap();

    tally.shared_cells += shared_cells(&room.snapshot());
    let again = Room::load(&room.snapshot());
    assert!(
        !again.poisoned(),
        "seed {seed}: the stored document is refused"
    );
    assert_eq!(room.structure(), again.structure(), "seed {seed}");
    assert_eq!(room.counts(), again.counts(), "seed {seed}");
    let txn = again.doc.transact();
    assert!(txn.state_vector().len() > 1, "seed {seed}: nobody wrote");
}

#[test]
fn honest_people_are_never_refused() {
    let stored = deck();
    let mut tally = Tally::default();
    for seed in 1..=SEEDS {
        session(seed, &stored, &mut tally);
    }
    // The sessions did what they are for.
    assert!(
        tally.taken > 100 * u32::try_from(SEEDS).unwrap(),
        "{tally:?}"
    );
    assert!(
        tally.undone > 10 * u32::try_from(SEEDS).unwrap(),
        "{tally:?}"
    );
    assert!(tally.shared_cells > 0, "{tally:?}");
}

/// The first move of a placeholder writes its frame, and undo takes the frame away again.
#[test]
fn the_first_frame_of_a_placeholder_can_be_undone() {
    let stored = deck();
    let mut person = Person::new(101, &stored);
    let mut room = Room::load(&stored);
    person.edit(|txn, roots| {
        let elements = roots.elements(txn, "s1");
        make(txn, &elements, "n1", element_entries("text", true));
    });
    person.edit(|txn, roots| {
        roots
            .element(txn, "s1", "n1")
            .insert(txn, "frame", any(&json!([0, 0, 1, 1])));
    });
    assert!(person.step_back(false));
    for update in std::mem::take(&mut person.outbox) {
        room.run(&update).unwrap();
    }
}
