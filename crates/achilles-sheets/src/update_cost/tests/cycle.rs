//! Each kind of transaction W4 promises, then undone, redone, undone and redone, through the
//! handler. The documents hold many deleted keys and deleted batch items, and block lists as long
//! as any may be.

use std::any::Any as StdAny;
use std::sync::{Arc, Mutex};

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler, WireUpdate, resolve_update};
use achilles_sheet_codec::limits::MAX_BLOCKS;
use yrs::undo::UndoManager;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, ClientID, Doc, Map, MapRef, ReadTxn, StateVector, Transact,
    TransactionMut, Update,
};

use super::super::count;
use crate::cost_fixtures::{entry, sheet, within};
use crate::handler::SheetsHandler;
use crate::room_state::SheetsRoomState;

/// The document and its room, as the server holds them.
pub(super) struct Server {
    handler: SheetsHandler,
    pub(super) doc: Doc,
    state: Box<dyn StdAny + Send>,
}

impl Server {
    pub(super) fn load(doc: Doc) -> Self {
        let handler = SheetsHandler::new();
        let mut state = handler.room_state(&doc);
        let room = state.downcast_mut::<SheetsRoomState>().unwrap();
        assert!(!room.poisoned);
        let longest = u32::try_from(MAX_BLOCKS).unwrap();
        room.block_index.lengthen_lists(longest);
        Self {
            handler,
            doc,
            state,
        }
    }

    pub(super) fn take(&mut self, bytes: &[u8], step: &str) {
        let wire = WireUpdate::decode(bytes).unwrap();
        let room = self.state.downcast_ref::<SheetsRoomState>().unwrap();
        let resolution = resolve_update(&self.doc, &room.index, &wire).unwrap();
        // The count alone, so that no new build of the index shortens the lists.
        assert!(
            count(room, &wire, &resolution).is_some(),
            "{step}: too costly"
        );
        self.handler
            .check_update(&self.doc, &wire, &mut *self.state)
            .unwrap_or_else(|refused| panic!("{step}: {refused:?}"));
        let mut recorder = ChangeRecorder::start(&self.doc, self.handler.roots());
        let update = Update::decode_v1(bytes).unwrap();
        let before = self.doc.transact().state_vector();
        recorder.apply(&self.doc, update).unwrap();
        let changes = recorder.finish();
        // An update sent again changes nothing, and the server then commits nothing.
        if before == self.doc.transact().state_vector()
            && changes.changed.is_empty()
            && changes.deleted.is_empty()
        {
            return;
        }
        self.handler
            .validate_changes(&self.doc, &changes, &mut *self.state)
            .unwrap_or_else(|refused| panic!("{step}: {refused:?}"));
    }
}

/// A client that holds what the server does and writes as `client`, with its undo manager.
struct Editor {
    doc: Doc,
    undo: UndoManager<()>,
    sent: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Editor {
    fn new(server: &Doc, client: ClientID, cells: &ArrayRef) -> Self {
        let doc = Doc::with_options(yrs::Options {
            client_id: client,
            offset_kind: yrs::OffsetKind::Utf16,
            ..Default::default()
        });
        let stored = server
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let stored = Update::decode_v1(&stored).unwrap();
        doc.transact_mut().apply_update(stored).unwrap();
        let mut undo: UndoManager<()> = UndoManager::new();
        undo.expand_scope(&doc, &within(&doc, cells));
        undo.expand_scope(&doc, &doc.get_or_insert_map("styles"));
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&sent);
        doc.observe_update_v1("sent", move |_, event| {
            sink.lock().unwrap().push(event.update.clone());
        })
        .unwrap();
        Self { doc, undo, sent }
    }

    fn send(&self, server: &mut Server, step: &str) {
        let sent: Vec<Vec<u8>> = self.sent.lock().unwrap().drain(..).collect();
        assert_eq!(sent.len(), 1, "{step}");
        server.take(&sent[0], step);
    }
}

struct Shared {
    batch: ArrayRef,
    styles: MapRef,
}

/// What one case stores, and the transaction it then makes.
struct Case {
    name: &'static str,
    /// Fills the batch the case writes to.
    stored: fn(&ArrayRef, &mut TransactionMut),
    edit: fn(&Shared, &mut TransactionMut),
}

/// Entries that are each a block of their own.
fn apart(batch: &ArrayRef, txn: &mut TransactionMut, count: usize) {
    for at in 0..count {
        batch.push_front(txn, entry(97, at));
    }
}

/// One block of entries of which `dead` more were deleted, every other one from the start.
fn holed(batch: &ArrayRef, txn: &mut TransactionMut, live: u32, dead: u32) {
    let entries: Vec<Any> = (0..live + dead).map(|at| entry(96, at as usize)).collect();
    batch.insert_range(txn, 0, entries);
    for at in 0..dead {
        batch.remove(txn, at);
    }
}

fn plain() -> Any {
    Any::Map(Arc::default())
}

fn delete_every_other(shared: &Shared, txn: &mut TransactionMut) {
    for at in 0..500 {
        shared.batch.remove(txn, at);
    }
}

fn clear(shared: &Shared, txn: &mut TransactionMut) {
    shared.batch.remove_range(txn, 0, 500);
}

fn push(shared: &Shared, txn: &mut TransactionMut) {
    for at in 0..500 {
        shared.batch.push_front(txn, entry(98, at));
    }
}

fn insert(shared: &Shared, txn: &mut TransactionMut) {
    for at in 0..500 {
        shared.batch.insert(txn, 1 + 2 * at, entry(98, at as usize));
    }
}

fn rewrite_old_keys(shared: &Shared, txn: &mut TransactionMut) {
    for at in 0..250 {
        shared.styles.insert(txn, format!("old{at}"), plain());
    }
}

/// 250 keys written over, and as many new ones as the limit on styles leaves.
fn rewrite(shared: &Shared, txn: &mut TransactionMut) {
    rewrite_old_keys(shared, txn);
    for at in 0..3_750 {
        shared.styles.insert(txn, format!("new{at}"), plain());
    }
}

fn new_keys(shared: &Shared, txn: &mut TransactionMut) {
    for at in 250..4_000 {
        shared.styles.insert(txn, format!("new{at}"), plain());
    }
}

const CASES: [Case; 8] = [
    Case {
        name: "deletes inside a batch",
        stored: |batch, txn| {
            let entries: Vec<Any> = (0..1_000).map(|at| entry(96, at)).collect();
            batch.insert_range(txn, 0, entries);
        },
        edit: delete_every_other,
    },
    Case {
        name: "deletes inside a batch with holes",
        stored: |batch, txn| holed(batch, txn, 500, 500),
        edit: clear,
    },
    Case {
        name: "a clear of items that are each a block",
        stored: |batch, txn| apart(batch, txn, 500),
        edit: clear,
    },
    Case {
        name: "new blocks pushed into one place",
        stored: |batch, txn| apart(batch, txn, 500),
        edit: push,
    },
    Case {
        name: "inserts inside a batch",
        stored: |batch, txn| {
            let entries: Vec<Any> = (0..500).map(|at| entry(96, at)).collect();
            batch.insert_range(txn, 0, entries);
        },
        edit: insert,
    },
    Case {
        name: "inserts inside a batch with holes",
        stored: |batch, txn| holed(batch, txn, 500, 500),
        edit: |shared, txn| {
            for at in 0..250 {
                shared.batch.insert(txn, 1 + 2 * at, entry(98, at as usize));
            }
        },
    },
    Case {
        name: "keys written again and new ones",
        stored: |_, _| {},
        edit: rewrite,
    },
    Case {
        name: "new keys",
        stored: |_, _| {},
        edit: new_keys,
    },
];

/// The seed with the batch of the case, many deleted batch items, many deleted style keys and 250
/// keys that have been written over before.
fn document(case: &Case) -> (Doc, ArrayRef, ArrayRef) {
    let (doc, cells, _) = sheet(0, 0);
    let styles = doc.get_or_insert_map("styles");
    let mut txn = doc.transact_mut();
    for _ in 0..4 {
        let other = cells.push_back(&mut txn, ArrayPrelim::default());
        holed(&other, &mut txn, 1_000, 1_000);
    }
    for at in 0..5_000 {
        styles.insert(&mut txn, format!("gone{at}"), plain());
    }
    for at in 0..5_000 {
        styles.remove(&mut txn, &format!("gone{at}"));
    }
    for _ in 0..4 {
        for at in 0..250 {
            styles.insert(&mut txn, format!("old{at}"), plain());
        }
    }
    let batch = cells.push_back(&mut txn, ArrayPrelim::default());
    (case.stored)(&batch, &mut txn);
    drop(txn);
    (doc, cells, batch)
}

/// The edit, then undo, redo, undo and redo. The writer either wrote the whole document, and so
/// owns its long block list, or writes here for the first time.
fn cycle(case: &Case, owner: bool) {
    let (doc, cells, batch) = document(case);
    let writer = if owner {
        doc.client_id()
    } else {
        ClientID::new(u64::from(u32::MAX))
    };
    let mut editor = Editor::new(&doc, writer, &cells);
    let shared = Shared {
        batch: within(&editor.doc, &batch),
        styles: editor.doc.get_or_insert_map("styles"),
    };
    let mut server = Server::load(doc);
    let step = |what: &str| format!("{}, owner {owner}: {what}", case.name);

    (case.edit)(&shared, &mut editor.doc.transact_mut());
    editor.send(&mut server, &step("edit"));
    for turn in ["first", "second"] {
        assert!(editor.undo.undo_blocking());
        editor.send(&mut server, &step(&format!("{turn} undo")));
        assert!(editor.undo.redo_blocking());
        editor.send(&mut server, &step(&format!("{turn} redo")));
    }
}

#[test]
fn every_promised_transaction_can_be_undone_and_redone() {
    for case in &CASES {
        for owner in [true, false] {
            cycle(case, owner);
        }
    }
}

/// A writer that has not heard that another wrote the same keys writes over them.
#[test]
fn keys_written_again_over_entries_the_writer_has_not_seen_are_taken() {
    let case = &CASES[6];
    let (doc, cells, _) = document(case);
    let editor = Editor::new(&doc, ClientID::new(7), &cells);
    let other = Editor::new(&doc, ClientID::new(8), &cells);
    let mut server = Server::load(doc);
    for (writer, who) in [(&other, "other"), (&editor, "editor")] {
        let shared = Shared {
            batch: within(&writer.doc, &cells),
            styles: writer.doc.get_or_insert_map("styles"),
        };
        rewrite_old_keys(&shared, &mut writer.doc.transact_mut());
        writer.send(&mut server, who);
    }
}
