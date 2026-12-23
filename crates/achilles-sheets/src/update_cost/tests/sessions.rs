//! Long random sessions of two honest clients on one large sheet, each with its own undo
//! manager, who go offline and send updates again. The server takes every update. The seeds are
//! fixed, and a failure names the seed and the step, so it can be replayed.

use std::sync::{Arc, Mutex};

use yrs::types::ToJson;
use yrs::undo::UndoManager;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, ClientID, Doc, Map, MapRef, Origin, Out, ReadTxn,
    StateVector, Transact, TransactionMut, Update,
};

use super::cycle::Server;
use crate::cost_fixtures::sheet;

const SEEDS: [u64; 4] = [1, 2, 3, 4];
const STEPS: usize = 120;
const REMOTE: &str = "remote";
/// Structure is written outside the undo manager (W2).
const STRUCTURE: &str = "structure";
/// Lists of the sheet the sessions write to.
const LISTS: [&str; 5] = ["cells", "cellStyles", "rows", "cols", "deletedRows"];

/// SplitMix64, so that a session is the same on every run.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(n.max(1)).unwrap()).unwrap()
    }
}

struct Shared {
    sheets: MapRef,
    styles: MapRef,
    names: MapRef,
}

impl Shared {
    fn of(doc: &Doc) -> Self {
        Self {
            sheets: doc.get_or_insert_map("sheets"),
            styles: doc.get_or_insert_map("styles"),
            names: doc.get_or_insert_map("names"),
        }
    }

    fn list(&self, txn: &impl ReadTxn, name: &str) -> ArrayRef {
        let Some(Out::YMap(sheet)) = self.sheets.get(txn, "s1") else {
            panic!("the sheet");
        };
        let Some(Out::YArray(list)) = sheet.get(txn, name) else {
            panic!("the {name} list");
        };
        list
    }
}

struct Client {
    doc: Doc,
    shared: Shared,
    undo: UndoManager<()>,
    /// What it wrote and has not sent.
    queued: Arc<Mutex<Vec<Vec<u8>>>>,
    sent: Vec<Vec<u8>>,
    /// How much of the server's log it has seen.
    seen: usize,
    offline: bool,
    name: &'static str,
    /// The most live styles it keeps, so that both together stay within the limit.
    styles: usize,
    /// The items it appended to the last batch of each list.
    appended: [usize; LISTS.len()],
    serial: u32,
}

impl Client {
    fn new(server: &Doc, id: u64, name: &'static str, styles: usize) -> Self {
        let doc = Doc::with_options(yrs::Options {
            client_id: ClientID::new(id),
            offset_kind: yrs::OffsetKind::Utf16,
            ..Default::default()
        });
        let shared = Shared::of(&doc);
        let stored = server
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let stored = Update::decode_v1(&stored).unwrap();
        doc.transact_mut_with(REMOTE).apply_update(stored).unwrap();
        let queued = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&queued);
        let remote = Origin::from(REMOTE);
        doc.observe_update_v1("sent", move |txn, event| {
            if txn.origin() != Some(&remote) {
                sink.lock().unwrap().push(event.update.clone());
            }
        })
        .unwrap();
        let mut undo: UndoManager<()> = UndoManager::new();
        undo.expand_scope(&doc, &shared.sheets);
        undo.expand_scope(&doc, &shared.styles);
        undo.expand_scope(&doc, &shared.names);
        Self {
            doc,
            shared,
            undo,
            queued,
            sent: Vec::new(),
            seen: 0,
            offline: false,
            name,
            styles,
            appended: [0; LISTS.len()],
            serial: 0,
        }
    }

    fn id(&mut self) -> String {
        self.serial += 1;
        format!("{}{:07}", self.name, self.serial)
    }

    /// Sends what is queued, one update at a time, and then takes what the others wrote.
    fn sync(&mut self, server: &mut Server, log: &mut Vec<(&'static str, Vec<u8>)>, step: &str) {
        let queued: Vec<Vec<u8>> = self.queued.lock().unwrap().drain(..).collect();
        for update in queued {
            server.take(&update, step);
            self.sent.push(update.clone());
            log.push((self.name, update));
        }
        for (from, update) in &log[self.seen..] {
            if *from != self.name {
                let update = Update::decode_v1(update).unwrap();
                self.doc
                    .transact_mut_with(REMOTE)
                    .apply_update(update)
                    .unwrap();
            }
        }
        self.seen = log.len();
    }

    /// The batch of list `at` that `count` more items go into: the last one, or a new one when
    /// the last is full.
    fn batch(&mut self, at: usize, count: usize) -> ArrayRef {
        let (list, last) = {
            let txn = self.doc.transact();
            let list = self.shared.list(&txn, LISTS[at]);
            let last = list
                .len(&txn)
                .checked_sub(1)
                .and_then(|i| list.get(&txn, i));
            let fits = match &last {
                Some(Out::YArray(batch)) => {
                    batch.len(&txn) < 256 && self.appended[at] + count <= 1_000
                }
                _ => false,
            };
            (list, last.filter(|_| fits))
        };
        if let Some(Out::YArray(batch)) = last {
            self.appended[at] += count;
            return batch;
        }
        self.appended[at] = count;
        let mut txn = self.doc.transact_mut_with(STRUCTURE);
        list.push_back(&mut txn, ArrayPrelim::default())
    }

    /// Sets and clears keys of an entry list (W1): every entry of a key goes, and one is appended
    /// for each key that is set.
    fn write(&mut self, at: usize, set: Vec<(String, Any)>, clear: &[String]) {
        let batch = self.batch(at, set.len());
        let mut txn = self.doc.transact_mut();
        let list = self.shared.list(&txn, LISTS[at]);
        let keys: std::collections::HashSet<&str> = set
            .iter()
            .map(|(key, _)| key.as_str())
            .chain(clear.iter().map(String::as_str))
            .collect();
        remove_where(&list, &mut txn, |key| keys.contains(key));
        let entries: Vec<Any> = set
            .into_iter()
            .map(|(key, value)| Any::from(vec![Any::from(key), value]))
            .collect();
        if !entries.is_empty() {
            let end = batch.len(&txn);
            batch.insert_range(&mut txn, end, entries);
        }
    }

    /// The live keys of an entry list.
    fn keys(&self, at: usize) -> Vec<String> {
        let txn = self.doc.transact();
        let list = self.shared.list(&txn, LISTS[at]);
        let mut keys = Vec::new();
        for batch in list.iter(&txn) {
            let Out::YArray(batch) = batch else { continue };
            for item in batch.iter(&txn) {
                if let Out::Any(Any::Array(entry)) = item
                    && let Some(Any::String(key)) = entry.first()
                {
                    keys.push(key.to_string());
                }
            }
        }
        keys
    }

    /// The keys of a map this client wrote.
    fn own(&self, map: &MapRef) -> Vec<String> {
        let txn = self.doc.transact();
        let mut keys: Vec<String> = map
            .keys(&txn)
            .filter(|key| key.starts_with(self.name))
            .map(str::to_owned)
            .collect();
        keys.sort_unstable();
        keys
    }

    /// One tracked transaction of a kind W4 promises.
    fn edit(&mut self, rng: &mut Rng) -> &'static str {
        match rng.below(10) {
            0 => {
                let at = rng.below(2);
                let value = if at == 0 { Any::from(1) } else { "st1".into() };
                self.write(
                    at,
                    vec![(format!("r{}:c{}", rng.below(40), rng.below(8)), value)],
                    &[],
                );
                "a cell"
            }
            1 => {
                // Up to 240 cells over some that are there.
                let at = rng.below(2);
                let value = if at == 0 { Any::from(2) } else { "st2".into() };
                let first = rng.below(400);
                let set = (first..first + 1 + rng.below(240))
                    .map(|cell| (format!("r{}:c{}", cell / 8, cell % 8), value.clone()))
                    .collect();
                self.write(at, set, &[]);
                "a paste"
            }
            2 => {
                let at = rng.below(2);
                let keys = self.keys(at);
                let first = rng.below(keys.len());
                let stride = 1 + rng.below(3);
                let clear: Vec<String> = keys
                    .into_iter()
                    .skip(first)
                    .step_by(stride)
                    .take(1 + rng.below(240))
                    .collect();
                // A key may have two entries after two offline writes, so 240 keys stay within
                // 500 items.
                self.write(at, Vec::new(), &clear);
                "a clear"
            }
            3 => {
                self.styles(rng);
                "styles"
            }
            4 => {
                self.new_styles(rng);
                "many new styles"
            }
            5 => {
                let names = self.shared.names.clone();
                let old = self.own(&names);
                let new: Vec<String> = (0..rng.below(40)).map(|_| self.id()).collect();
                let mut txn = self.doc.transact_mut();
                for key in old.iter().skip(rng.below(old.len())).take(rng.below(60)) {
                    if old.len() > 600 || rng.below(2) == 0 {
                        names.remove(&mut txn, key);
                    } else {
                        names.insert(&mut txn, key.as_str(), "=2");
                    }
                }
                if old.len() < 600 {
                    for key in new {
                        names.insert(&mut txn, key, "=1");
                    }
                }
                "names"
            }
            6 => {
                let at = 2 + rng.below(2);
                self.insert_ids(rng, at);
                "inserted rows or columns"
            }
            7 => {
                let ids = (0..1 + rng.below(40))
                    .map(|_| Any::from(format!("r{}", 1 + rng.below(1_000))))
                    .collect::<Vec<_>>();
                let batch = self.batch(4, ids.len());
                let mut txn = self.doc.transact_mut();
                let end = batch.len(&txn);
                batch.insert_range(&mut txn, end, ids);
                "deleted rows"
            }
            _ => {
                // Cells spread over the grid, each a key of its own.
                let at = rng.below(2);
                let value = if at == 0 { Any::from(3) } else { "st3".into() };
                let set = (0..1 + rng.below(100))
                    .map(|i| (format!("r{}:c{}", i, rng.below(8)), value.clone()))
                    .collect();
                self.write(at, set, &[]);
                "cells down a column"
            }
        }
    }

    /// Writes over some styles of its own, removes some and adds a few.
    fn styles(&mut self, rng: &mut Rng) {
        let styles = self.shared.styles.clone();
        let old = self.own(&styles);
        let new: Vec<String> = (0..rng.below(20)).map(|_| self.id()).collect();
        let bold = Any::Map(Arc::new([("bold".to_owned(), true.into())].into()));
        let mut txn = self.doc.transact_mut();
        let first = rng.below(old.len());
        for key in old.iter().skip(first).take(rng.below(250)) {
            if rng.below(3) == 0 {
                styles.remove(&mut txn, key);
            } else {
                styles.insert(&mut txn, key.as_str(), bold.clone());
            }
        }
        if old.len() + new.len() <= self.styles {
            for key in new {
                styles.insert(&mut txn, key, bold.clone());
            }
        }
    }

    /// As many styles never written before as its share of the limit leaves.
    fn new_styles(&mut self, rng: &mut Rng) {
        let styles = self.shared.styles.clone();
        let room = self.styles.saturating_sub(self.own(&styles).len());
        if room < 200 {
            // Frees some for a later step.
            let old = self.own(&styles);
            let mut txn = self.doc.transact_mut();
            for key in old.iter().take(400 + rng.below(100)) {
                styles.remove(&mut txn, key);
            }
            return;
        }
        let new: Vec<String> = (0..room).map(|_| self.id()).collect();
        let mut txn = self.doc.transact_mut();
        for key in new {
            styles.insert(&mut txn, key, Any::Map(Arc::default()));
        }
    }

    /// Up to 256 ids next to a neighbour, in its batch (W5), while the batch stays within what a
    /// list may hold.
    fn insert_ids(&mut self, rng: &mut Rng, at: usize) {
        let count = 1 + rng.below(256);
        if self.appended[at] + count > 600 {
            return;
        }
        let ids: Vec<Any> = (0..count).map(|_| Any::from(self.id())).collect();
        let mut txn = self.doc.transact_mut();
        let list = self.shared.list(&txn, LISTS[at]);
        let Some(Out::YArray(batch)) = list.get(&txn, 0) else {
            panic!("a batch of ids");
        };
        let place = u32::try_from(rng.below(batch.len(&txn) as usize + 1)).unwrap();
        batch.insert_range(&mut txn, place, ids);
        self.appended[at] += count;
    }
}

/// Removes every entry of an entry list whose key `gone` names.
fn remove_where(list: &ArrayRef, txn: &mut TransactionMut, gone: impl Fn(&str) -> bool) {
    let batches: Vec<ArrayRef> = list
        .iter(txn)
        .filter_map(|batch| match batch {
            Out::YArray(batch) => Some(batch),
            _ => None,
        })
        .collect();
    for batch in batches {
        let found: Vec<u32> = (0..)
            .zip(batch.iter(txn))
            .filter_map(|(at, item)| match item {
                Out::Any(Any::Array(entry)) => match entry.first() {
                    Some(Any::String(key)) if gone(key) => Some(at),
                    _ => None,
                },
                _ => None,
            })
            .collect();
        for at in found.into_iter().rev() {
            batch.remove(txn, at);
        }
    }
}

/// The document: the seed, then what the two clients wrote and mostly deleted before the
/// sessions, so that its lists and maps hold many deleted items and each client owns a block list.
fn document() -> Doc {
    let (doc, _, _) = sheet(0, 0);
    for (name, id) in [("a", 11), ("b", 12)] {
        let writer = Client::new(&doc, id, name, 0);
        let shared = &writer.shared;
        let mut txn = writer.doc.transact_mut();
        for held in ["cells", "cellStyles"] {
            let list = shared.list(&txn, held);
            for batch in 0..4 {
                let entries: Vec<Any> = (0..1_000)
                    .map(|i| {
                        let key = format!("{name}{batch}x{i}:c1");
                        Any::from(vec![Any::from(key), "st".into()])
                    })
                    .collect();
                let batch = list.push_back(&mut txn, ArrayPrelim::from(entries));
                for i in 0..400 {
                    batch.remove_range(&mut txn, i, 1);
                }
                batch.remove_range(&mut txn, 0, 400);
            }
        }
        for i in 0..1_500 {
            shared
                .styles
                .insert(&mut txn, format!("{name}gone{i}"), "x");
            shared.styles.remove(&mut txn, &format!("{name}gone{i}"));
        }
        drop(txn);
        let written = writer.queued.lock().unwrap().clone();
        for update in written {
            let update = Update::decode_v1(&update).unwrap();
            doc.transact_mut().apply_update(update).unwrap();
        }
    }
    doc
}

fn session(seed: u64) {
    let mut rng = Rng(seed);
    let doc = document();
    let mut clients = [
        Client::new(&doc, 11, "a", 3_000),
        Client::new(&doc, 12, "b", 900),
    ];
    let mut server = Server::load(doc);
    let mut log = Vec::new();

    for number in 0..STEPS {
        let client = &mut clients[rng.below(2)];
        let step = format!("seed {seed}, step {number}, client {}", client.name);
        if !client.offline {
            client.sync(&mut server, &mut log, &step);
        }
        match rng.below(12) {
            0 => client.offline = !client.offline,
            1 => {
                if let Some(update) = client.sent.get(rng.below(client.sent.len())) {
                    server.take(update, &format!("{step}: sent again"));
                }
            }
            2 | 3 => {
                // Several steps back, and some or all of them forward again.
                let back = (0..1 + rng.below(4))
                    .take_while(|_| client.undo.undo_blocking())
                    .count();
                if !client.offline {
                    client.sync(&mut server, &mut log, &format!("{step}: undo"));
                }
                for _ in 0..rng.below(back + 1) {
                    client.undo.redo_blocking();
                }
                if !client.offline {
                    client.sync(&mut server, &mut log, &format!("{step}: redo"));
                }
            }
            _ => {
                let what = client.edit(&mut rng);
                // Each transaction is a step of its own to undo (W4).
                client.undo.reset();
                if !client.offline {
                    client.sync(&mut server, &mut log, &format!("{step}: {what}"));
                }
            }
        }
    }

    // Both come back, and each then hears what the other sent last.
    for _ in 0..2 {
        for client in &mut clients {
            client.sync(&mut server, &mut log, &format!("seed {seed}, the end"));
        }
    }
    for client in &clients {
        for root in ["order", "sheets", "styles", "names"] {
            assert!(
                json(&client.doc, root) == json(&server.doc, root),
                "seed {seed}: client {} ends with other {root}",
                client.name
            );
        }
    }
}

fn json(doc: &Doc, root: &str) -> Any {
    if root == "order" {
        let order = doc.get_or_insert_array(root);
        return order.to_json(&doc.transact());
    }
    let map = doc.get_or_insert_map(root);
    map.to_json(&doc.transact())
}

#[test]
fn every_update_of_long_honest_sessions_is_taken() {
    for seed in SEEDS {
        session(seed);
    }
}
