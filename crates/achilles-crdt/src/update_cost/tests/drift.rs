//! The index against a fresh count of the same document, over random edits by several writers:
//! inserts, deletes, map keys, undo, redo and a reload in the middle.
//!
//! How far above the full count the index may be: no more than [`BlockIndex::drift`] in all, and
//! in any one place. It is never below it. What it holds as deleted, which keys show an entry, the
//! origins of every clock and the blocks that share one are exact.

use std::collections::HashMap;

use yrs::undo::UndoManager;
use yrs::{Any, Array, ArrayPrelim, ArrayRef, Map, MapPrelim, MapRef, Out};

use super::*;

const SERVER: u64 = 1_000;
const WRITERS: [u64; 3] = [11, 12, 13];

/// A small repeatable random source.
struct Random(u64);

impl Random {
    fn below(&mut self, most: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        u32::try_from(self.0 % u64::from(most.max(1))).unwrap()
    }
}

struct Writer {
    doc: Doc,
    undo: UndoManager<()>,
    sent: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Writer {
    fn new(server: &Doc, client: u64) -> Self {
        let doc = copy(server, client);
        let sent = sent(&doc);
        let mut undo: UndoManager<()> = UndoManager::new();
        undo.expand_scope(&doc, &doc.get_or_insert_array("a"));
        undo.expand_scope(&doc, &doc.get_or_insert_array("lists"));
        undo.expand_scope(&doc, &doc.get_or_insert_map("m"));
        undo.include_origin("local");
        Self { doc, undo, sent }
    }

    fn receive(&self, server: &Doc) {
        let held = self.doc.transact().state_vector();
        let missing = server.transact().encode_state_as_update_v1(&held);
        apply(&self.doc, &missing);
        self.sent.lock().unwrap().clear();
    }

    /// The root list, or one of the lists in `lists`, which are never deleted.
    fn list(&self, random: &mut Random) -> ArrayRef {
        let which = random.below(4);
        if which == 0 {
            return self.doc.transact().get_array("a").unwrap();
        }
        let txn = self.doc.transact();
        let lists = txn.get_array("lists").unwrap();
        match lists.get(&txn, which - 1) {
            Some(Out::YArray(list)) => list,
            other => panic!("not a list: {other:?}"),
        }
    }

    fn map(&self) -> MapRef {
        self.doc.transact().get_map("m").unwrap()
    }

    /// The map after the lists in `lists`, which is never deleted either.
    fn nested_map(&self) -> MapRef {
        let txn = self.doc.transact();
        let lists = txn.get_array("lists").unwrap();
        match lists.get(&txn, 3) {
            Some(Out::YMap(map)) => map,
            other => panic!("not a map: {other:?}"),
        }
    }

    fn step(&mut self, random: &mut Random) {
        match random.below(12) {
            0..=2 => {
                let list = self.list(random);
                let mut txn = self.doc.transact_mut_with("local");
                for _ in 0..=random.below(2) {
                    let at = random.below(list.len(&txn) + 1);
                    let values = vec![7_i32; 1 + random.below(4) as usize];
                    list.insert_range(&mut txn, at, values);
                }
            }
            3 => {
                let list = self.list(random);
                list.push_back(&mut self.doc.transact_mut_with("local"), 1);
            }
            4 | 5 => {
                let list = self.list(random);
                let mut txn = self.doc.transact_mut_with("local");
                let len = list.len(&txn);
                if len > 0 {
                    let at = random.below(len);
                    let count = 1 + random.below((len - at).min(9));
                    list.remove_range(&mut txn, at, count);
                }
            }
            6 => {
                let map = self.map();
                let key = format!("k{}", random.below(4));
                let mut txn = self.doc.transact_mut_with("local");
                if random.below(3) == 0 {
                    map.remove(&mut txn, &key);
                } else {
                    map.insert(&mut txn, key, Any::Null);
                }
            }
            7 => {
                self.undo.undo_blocking();
            }
            8 | 9 => {
                self.undo.redo_blocking();
            }
            _ => {
                let map = self.nested_map();
                let key = format!("k{}", random.below(4));
                let mut txn = self.doc.transact_mut_with("local");
                if random.below(3) == 0 {
                    map.remove(&mut txn, &key);
                } else {
                    map.insert(&mut txn, key, Any::Null);
                }
            }
        }
    }
}

/// The blocks each place of the document holds, keyed as `blocks` keys them.
fn places_of(doc: &Doc, blocks: &BlockIndex) -> (BlockIndex, HashMap<u64, u32>) {
    let wire = WireUpdate::decode(&state_of(doc)).unwrap();
    let (_, resolution) = resolve_build(doc, &wire).unwrap();
    let mut places = HashMap::new();
    for resolved in resolution.blocks() {
        if let Some(place) = blocks.place_key(&resolved.nominal) {
            *places.entry(place).or_insert(0) += 1;
        }
    }
    (blocks.built_again(&wire, &resolution), places)
}

/// The origins of every stored clock, and the blocks and types they are counted in.
fn compare_origins(index: &BlockIndex, fresh: &BlockIndex, step: usize) {
    for (&client, held) in &fresh.clients {
        for clock in 0..held.end {
            let id = Wid::new(client, clock);
            assert_eq!(
                index.origin_at(id),
                fresh.origin_at(id),
                "step {step}: {id:?}"
            );
            assert_eq!(
                index.right_at(id),
                fresh.right_at(id),
                "step {step}: {id:?}"
            );
            let after = Left::After(id);
            assert_eq!(
                index.followers(after),
                fresh.followers(after),
                "step {step}: {id:?}"
            );
            if let Some(origin @ Left::Front(_)) = fresh.origin_at(id) {
                assert_eq!(
                    index.followers(origin),
                    fresh.followers(origin),
                    "step {step}: {id:?}"
                );
            }
        }
    }
    assert!(fresh.children.is_subset(&index.children), "step {step}");
    assert!(fresh.keys.is_subset(&index.keys), "step {step}");
}

/// The index holds everything a fresh count holds, and at most its drift more.
fn compare(room: &Room, step: usize) -> usize {
    let (fresh, places) = places_of(&room.doc, &room.blocks);
    let drift = room.blocks.drift();
    compare_origins(&room.blocks, &fresh, step);
    let (mut held, mut full) = (0, 0);
    for (client, fresh) in &fresh.clients {
        let index = &room.blocks.clients[client];
        assert_eq!(index.end, fresh.end, "step {step}");
        for clock in fresh.starts.keys() {
            assert!(index.starts.contains_key(clock), "step {step}: {clock}");
        }
        // A start the index takes for sure is one yrs has not joined away.
        for (clock, start) in &index.starts {
            let follows = start.left.follows();
            assert!(follows || fresh.starts.contains_key(clock), "step {step}");
        }
        assert_eq!(index.deleted, fresh.deleted, "step {step}");
        held += index.starts.len();
        full += fresh.starts.len();
    }
    assert!(held - full <= drift, "step {step}: {held} {full} {drift}");
    let map = room.doc.transact().get_map("m").unwrap();
    for key in ["k0", "k1", "k2", "k3"] {
        let place = NominalPlace::Root {
            name: "m".into(),
            key: Some(key.into()),
        };
        let place = room.blocks.place_key(&place).unwrap();
        let shown = map.contains_key(&room.doc.transact(), key);
        assert_eq!(
            room.blocks.live(place).is_some(),
            shown,
            "step {step}: {key}"
        );
    }
    for (place, &count) in &places {
        let index = room.blocks.places.get(place).copied().unwrap_or_default();
        assert!(index >= count, "step {step}: a place is counted short");
        assert!((index - count) as usize <= drift, "step {step}");
    }
    held - full
}

fn server() -> Doc {
    let doc = document(SERVER);
    let lists = doc.get_or_insert_array("lists");
    let root = doc.get_or_insert_array("a");
    let map = doc.get_or_insert_map("m");
    let mut txn = doc.transact_mut();
    for _ in 0..3 {
        lists.push_back(&mut txn, ArrayPrelim::from([1, 2, 3]));
    }
    lists.push_back(&mut txn, MapPrelim::default());
    root.insert_range(&mut txn, 0, [1, 2, 3, 4]);
    map.insert(&mut txn, "k0", Any::Null);
    drop(txn);
    doc
}

#[test]
fn the_index_never_counts_short_and_a_new_build_is_exact() {
    for seed in [1_u64, 2, 3] {
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let server = server();
        let mut writers = WRITERS.map(|client| Writer::new(&server, client));
        let mut room = Room::load(server);
        let mut furthest = 0;
        let mut version = state_of(&room.doc);
        for step in 0..600 {
            if step == 150 {
                version = state_of(&room.doc);
            }
            // A restore: the room starts over from an older state, and writers that saw a newer
            // one start over with it.
            if step == 450 {
                let restored = document(SERVER);
                apply(&restored, &version);
                room = Room::load(restored);
                writers = WRITERS.map(|client| Writer::new(&room.doc, client + 100));
                assert_eq!(compare(&room, step), 0);
            }
            if step == 300 {
                room = Room::load(copy(&room.doc, SERVER + 1));
                assert_eq!(room.blocks.drift(), 0);
            }
            let writer = &mut writers[random.below(3) as usize];
            // A writer that has not heard from the server writes against what it last saw.
            if random.below(3) == 0 {
                writer.receive(&room.doc);
            }
            writer.step(&mut random);
            let updates: Vec<Vec<u8>> = writer.sent.lock().unwrap().drain(..).collect();
            for update in updates {
                room.take(&update);
            }
            furthest = furthest.max(compare(&room, step));
        }
        // The edits join blocks, so the index does run ahead of the document.
        assert!(furthest > 0);

        let recounted = Room::load(copy(&room.doc, SERVER + 2));
        assert_eq!(recounted.blocks.drift(), 0);
        assert_eq!(compare(&recounted, 600), 0);
        assert!(!recounted.blocks.keys.is_empty());
        let (_, places) = places_of(&recounted.doc, &recounted.blocks);
        assert_eq!(recounted.blocks.places, places);
    }
}
