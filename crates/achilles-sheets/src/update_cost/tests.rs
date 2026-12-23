//! What a client is told it may always send (docs/sheets.md, W4), in the largest document.
#![allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]

use std::sync::{Arc, Mutex};

use achilles_crdt::resolve_update;
use achilles_sheet_codec::limits::MAX_BLOCKS;
use yrs::undo::UndoManager;
use yrs::{Any, Array, ArrayPrelim, ArrayRef, Map, ReadTxn, Transact};

use super::*;
use crate::cost_fixtures::{copy, entry, sheet, within, written};
use crate::room_state;

/// The check's answer for a document that holds as many blocks as one may.
fn answer(doc: &Doc, update: &WireUpdate) -> Result<(), HandlerViolation> {
    let mut state = room_state::build(doc);
    assert!(!state.poisoned);
    state.blocks = MAX_BLOCKS;
    let resolution = resolve_update(doc, &state.index, update).unwrap();
    check(doc, &state, update, &resolution)
}

/// Eight batches of 256 entries to delete from, and one batch of 2,000 blocks to write into.
fn document() -> (Doc, Vec<ArrayRef>, ArrayRef) {
    let (doc, cells, batches) = sheet(8, 256);
    let big = {
        let mut txn = doc.transact_mut();
        let big = cells.push_back(&mut txn, ArrayPrelim::default());
        for at in 0..2_000 {
            big.push_front(&mut txn, entry(99, at));
        }
        big
    };
    (doc, batches, big)
}

/// 1,000 delete ranges, none next to another, and 1,000 blocks `write` puts into one batch, which
/// then holds 3,000.
fn largest(write: impl Fn(&ArrayRef, &mut yrs::TransactionMut, u32)) -> WireUpdate {
    let (doc, batches, big) = document();
    let update = written(&doc, |copy| {
        let batches: Vec<ArrayRef> = batches.iter().map(|batch| within(copy, batch)).collect();
        let big = within(copy, &big);
        let mut txn = copy.transact_mut();
        for at in 0..1_000 {
            batches[at / 127].remove(&mut txn, at as u32 % 127 + 1);
        }
        for at in 0..1_000 {
            write(&big, &mut txn, at);
        }
    });
    let ranges: usize = update.delete_set.iter().map(|c| c.ranges.len()).sum();
    assert_eq!((ranges, update.iter_blocks().count()), (1_000, 1_000));
    assert_eq!(answer(&doc, &update), Ok(()));
    update
}

#[test]
fn a_thousand_blocks_and_a_thousand_delete_ranges_pass() {
    largest(|big, txn, at| {
        big.push_front(txn, entry(98, at as usize));
    });
}

/// Inserts in the middle count like delete ranges, so 1,000 of them stand in for both.
#[test]
fn a_thousand_inserts_in_the_middle_pass() {
    let (doc, _, big) = document();
    let update = written(&doc, |copy| {
        let big = within(copy, &big);
        let mut txn = copy.transact_mut();
        for at in 0..1_000 {
            big.insert(&mut txn, 1 + 2 * at, entry(98, at as usize));
        }
    });
    assert_eq!(update.iter_blocks().count(), 1_000);
    assert_eq!(answer(&doc, &update), Ok(()));
}

#[test]
fn four_thousand_new_keys_pass() {
    let (doc, _, _) = sheet(0, 0);
    let update = written(&doc, |copy| {
        let styles = copy.get_or_insert_map("styles");
        let mut txn = copy.transact_mut();
        for at in 0..4_000 {
            let plain = Any::Map(Arc::default());
            styles.insert(&mut txn, format!("s{at}"), plain);
        }
    });
    assert_eq!(update.iter_blocks().count(), 4_000);
    assert_eq!(answer(&doc, &update), Ok(()));
}

#[test]
fn the_undo_of_a_thousand_delete_ranges_passes() {
    let (doc, cells, batches) = sheet(8, 256);
    let editor = copy(&doc);
    let mut undo: UndoManager<()> = UndoManager::new();
    undo.expand_scope(&editor, &within(&editor, &cells));
    let before = editor.transact().state_vector();
    {
        let batches: Vec<ArrayRef> = batches.iter().map(|batch| within(&editor, batch)).collect();
        let mut txn = editor.transact_mut();
        for at in 0..1_000 {
            batches[at / 127].remove(&mut txn, at as u32 % 127 + 1);
        }
    }
    // The server takes the delete, then the client takes it back.
    let delete = editor.transact().encode_state_as_update_v1(&before);
    let delete = yrs::updates::decoder::Decode::decode_v1(&delete).unwrap();
    doc.transact_mut().apply_update(delete).unwrap();
    let sent = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&sent);
    editor
        .observe_update_v1("sent", move |_, event| {
            sink.lock().unwrap().clone_from(&event.update);
        })
        .unwrap();
    assert!(undo.undo_blocking());

    let update = WireUpdate::decode(&sent.lock().unwrap()).unwrap();
    assert_eq!(update.iter_blocks().count(), 1_000);
    assert_eq!(answer(&doc, &update), Ok(()));
}
