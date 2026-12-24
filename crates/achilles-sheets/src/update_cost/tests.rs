//! What a client is told it may always send (docs/sheets.md, W4), in the largest document.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

use std::sync::{Arc, Mutex};

use achilles_crdt::resolve_update;
use achilles_sheet_codec::limits::MAX_BLOCKS;
use yrs::undo::UndoManager;
use yrs::updates::decoder::Decode;
use yrs::{Any, Array, ArrayPrelim, ArrayRef, Map, ReadTxn, Transact, TransactionMut, Update};

use super::*;

mod cycle;
mod filter;
mod sessions;
use crate::cost_fixtures::{copy, entry, sheet, within, written};
use crate::room_state;

/// The check's answer for a document whose block lists are as long as any may be.
fn answer(doc: &Doc, update: &WireUpdate) -> Result<(), HandlerViolation> {
    let mut state = room_state::build(doc);
    assert!(!state.poisoned);
    let longest = u32::try_from(MAX_BLOCKS).unwrap();
    state.block_index.lengthen_lists(longest);
    let resolution = resolve_update(doc, &state.index, update).unwrap();
    check(doc, &mut state, update, &resolution).map(drop)
}

/// A sheet with one more batch, of `count` entries that are each a block of their own.
fn blocks_of_their_own(doc: &Doc, cells: &ArrayRef, count: usize) -> ArrayRef {
    let mut txn = doc.transact_mut();
    let batch = cells.push_back(&mut txn, ArrayPrelim::default());
    for at in 0..count {
        batch.push_front(&mut txn, entry(99, at));
    }
    batch
}

/// What `edit` writes into `list` on a copy of `doc`.
fn into(
    doc: &Doc,
    list: &ArrayRef,
    edit: impl FnOnce(&ArrayRef, &mut TransactionMut),
) -> WireUpdate {
    written(doc, |copy| {
        let list = within(copy, list);
        edit(&list, &mut copy.transact_mut());
    })
}

fn pieces(update: &WireUpdate) -> (usize, usize) {
    let ranges = update.delete_set.iter().map(|c| c.ranges.len()).sum();
    (ranges, update.iter_blocks().count())
}

#[test]
fn five_hundred_deletes_inside_a_batch_pass() {
    let (doc, _, batches) = sheet(1, 2_000);
    let update = into(&doc, &batches[0], |batch, txn| {
        for at in 0..500 {
            batch.remove(txn, 2 * at + 1);
        }
    });

    assert_eq!(pieces(&update), (500, 0));
    assert_eq!(answer(&doc, &update), Ok(()));
}

#[test]
fn a_clear_of_five_hundred_items_that_are_each_a_block_passes() {
    let (doc, cells, _) = sheet(0, 0);
    let batch = blocks_of_their_own(&doc, &cells, 500);
    let update = into(&doc, &batch, |batch, txn| batch.remove_range(txn, 0, 500));

    assert_eq!(pieces(&update), (1, 0));
    assert_eq!(answer(&doc, &update), Ok(()));
}

#[test]
fn five_hundred_new_blocks_into_one_place_pass() {
    let (doc, cells, _) = sheet(0, 0);
    let batch = blocks_of_their_own(&doc, &cells, 1_500);
    let update = into(&doc, &batch, |batch, txn| {
        for at in 0..500 {
            batch.push_front(txn, entry(98, at));
        }
    });

    assert_eq!(pieces(&update), (0, 500));
    assert_eq!(answer(&doc, &update), Ok(()));
}

#[test]
fn five_hundred_inserts_inside_a_batch_pass() {
    let (doc, _, batches) = sheet(1, 1_500);
    let update = into(&doc, &batches[0], |batch, txn| {
        for at in 0..500 {
            batch.insert(txn, 1 + 3 * at, entry(98, at as usize));
        }
    });

    assert_eq!(pieces(&update), (0, 500));
    assert_eq!(answer(&doc, &update), Ok(()));
}

/// Writing over an entry is one deleted item and one new block. The new keys come on top.
#[test]
fn two_hundred_and_fifty_keys_written_again_and_four_thousand_new_ones_pass() {
    let (doc, _, _) = sheet(0, 0);
    let styles = doc.get_or_insert_map("styles");
    let plain = || Any::Map(Arc::default());
    for at in 0..250 {
        styles.insert(&mut doc.transact_mut(), format!("old{at}"), plain());
    }
    let update = written(&doc, |copy| {
        let styles = copy.get_or_insert_map("styles");
        let mut txn = copy.transact_mut();
        for at in 0..250 {
            styles.insert(&mut txn, format!("old{at}"), plain());
        }
        for at in 0..4_000 {
            styles.insert(&mut txn, format!("new{at}"), plain());
        }
    });

    assert_eq!(pieces(&update).1, 4_250);
    assert_eq!(answer(&doc, &update), Ok(()));
}

/// The update a writer's undo sends, after the server took what `edit` wrote into `list`.
fn undone(
    doc: &Doc,
    cells: &ArrayRef,
    list: &ArrayRef,
    edit: impl FnOnce(&ArrayRef, &mut TransactionMut),
) -> WireUpdate {
    let editor = copy(doc);
    let mut undo: UndoManager<()> = UndoManager::new();
    undo.expand_scope(&editor, &within(&editor, cells));
    let before = editor.transact().state_vector();
    let list = within(&editor, list);
    edit(&list, &mut editor.transact_mut());
    let sent = editor.transact().encode_state_as_update_v1(&before);
    let sent = Update::decode_v1(&sent).unwrap();
    doc.transact_mut().apply_update(sent).unwrap();

    let back = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&back);
    editor
        .observe_update_v1("sent", move |_, event| {
            sink.lock().unwrap().clone_from(&event.update);
        })
        .unwrap();
    assert!(undo.undo_blocking());
    let back = back.lock().unwrap();
    WireUpdate::decode(&back).unwrap()
}

#[test]
fn the_undo_of_five_hundred_deletes_passes() {
    let (doc, cells, batches) = sheet(1, 2_000);
    let update = undone(&doc, &cells, &batches[0], |batch, txn| {
        for at in 0..500 {
            batch.remove(txn, 2 * at + 1);
        }
    });

    assert_eq!(pieces(&update).1, 500);
    assert_eq!(answer(&doc, &update), Ok(()));
}

#[test]
fn the_undo_of_five_hundred_new_blocks_passes() {
    let (doc, cells, batches) = sheet(1, 1_500);
    let update = undone(&doc, &cells, &batches[0], |batch, txn| {
        for at in 0..500 {
            batch.insert(txn, 1 + 3 * at, entry(98, at as usize));
        }
    });

    // The clocks of the inserted blocks are one run, so one range names them all.
    assert_eq!(pieces(&update), (1, 0));
    assert_eq!(answer(&doc, &update), Ok(()));
}

/// A column delete over many rows takes entries all over the batches. It has to be split.
#[test]
fn eleven_thousand_deletes_are_refused() {
    let (doc, _, batches) = sheet(3, 7_400);
    let update = written(&doc, |copy| {
        let batches: Vec<ArrayRef> = batches.iter().map(|batch| within(copy, batch)).collect();
        let mut txn = copy.transact_mut();
        for batch in &batches {
            for at in 0..3_700 {
                batch.remove(&mut txn, at + 1);
            }
        }
    });

    assert!(pieces(&update).0 >= 11_000);
    assert_eq!(answer(&doc, &update), Err(HandlerViolation::TooCostly));
}
