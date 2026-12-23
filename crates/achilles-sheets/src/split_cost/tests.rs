#![allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]

use yrs::{Array, ArrayRef, Doc, Transact};

use super::*;
use crate::cost_fixtures::{entry, sheet, within, written};
use crate::room_state::{self, encoded};

/// Block list length under which every cut moves 1,000 copies' worth of entries.
const LIST: u64 = 16_000;
const MOVE: u64 = 1_000;

/// The split cost of what `edit` does to a sheet with two batches of 100 entries, before and after
/// the document has been read.
fn costs(doc: &Doc, batches: &[ArrayRef], edit: impl FnOnce(&Doc, &[ArrayRef])) -> (u64, u64) {
    let state = room_state::build(doc);
    let update = written(doc, |copy| {
        let batches: Vec<ArrayRef> = batches.iter().map(|batch| within(copy, batch)).collect();
        edit(copy, &batches);
    });
    let splits = Splits {
        index: &state.index,
        nodes: &state.nodes,
        update: &update,
    };
    let stored = encoded(doc).unwrap();
    (splits.cost(LIST, None), splits.cost(LIST, Some(&stored)))
}

fn batches() -> (Doc, Vec<ArrayRef>) {
    let (doc, _, batches) = sheet(2, 100);
    (doc, batches)
}

#[test]
fn a_delete_range_inside_a_batch_copies_it_once_and_moves_twice() {
    let (doc, batches) = batches();
    let (cost, _) = costs(&doc, &batches, |copy, batches| {
        batches[0].remove_range(&mut copy.transact_mut(), 10, 5);
    });
    assert_eq!(cost, 100 + 2 * MOVE);
}

#[test]
fn each_end_of_a_run_that_splits_a_block_is_charged() {
    let (doc, batches) = batches();
    // The end of one batch and the start of the next: two ranges of one client's ids.
    let (cost, _) = costs(&doc, &batches, |copy, batches| {
        let mut txn = copy.transact_mut();
        batches[0].remove_range(&mut txn, 90, 10);
        batches[1].remove_range(&mut txn, 0, 10);
    });
    // The outer end of each range splits one batch. The other end is a block boundary already.
    assert_eq!(cost, 2 * (100 + MOVE));
}

#[test]
fn an_insert_in_the_middle_pays_for_both_origins() {
    let (doc, batches) = batches();
    let (cost, _) = costs(&doc, &batches, |copy, batches| {
        batches[0].insert(&mut copy.transact_mut(), 50, entry(9, 9));
    });
    assert_eq!(cost, 2 * (100 + MOVE));
}

#[test]
fn an_append_and_a_prepend_split_nothing() {
    let (doc, batches) = batches();
    let (cost, _) = costs(&doc, &batches, |copy, batches| {
        let mut txn = copy.transact_mut();
        batches[0].push_back(&mut txn, entry(9, 0));
        batches[1].push_front(&mut txn, entry(9, 1));
    });
    assert_eq!(cost, 0);
}

#[test]
fn a_delete_inside_a_deleted_run_costs_nothing_once_the_document_is_read() {
    let (doc, batches) = batches();
    let resent = written(&doc, |copy| {
        within(copy, &batches[0]).remove(&mut copy.transact_mut(), 20);
    });
    batches[0].remove_range(&mut doc.transact_mut(), 10, 50);
    let state = room_state::build(&doc);
    let splits = Splits {
        index: &state.index,
        nodes: &state.nodes,
        update: &resent,
    };
    let stored = encoded(&doc).unwrap();
    assert_eq!(splits.cost(LIST, None), 50 + 2 * MOVE);
    assert_eq!(splits.cost(LIST, Some(&stored)), 0);
}

#[test]
fn an_origin_on_a_deleted_entry_pays_the_moves_only() {
    let (doc, batches) = batches();
    // Written by a client that has not seen the delete, between two entries of the run.
    let unseen = written(&doc, |copy| {
        within(copy, &batches[0]).insert(&mut copy.transact_mut(), 20, entry(9, 9));
    });
    batches[0].remove_range(&mut doc.transact_mut(), 10, 50);
    let state = room_state::build(&doc);
    let splits = Splits {
        index: &state.index,
        nodes: &state.nodes,
        update: &unseen,
    };
    let stored = encoded(&doc).unwrap();
    assert_eq!(splits.cost(LIST, None), 2 * (50 + MOVE));
    assert_eq!(splits.cost(LIST, Some(&stored)), 2 * MOVE);
}

/// A client that rejoins sends its blocks again.
#[test]
fn blocks_the_document_holds_are_not_charged() {
    let (doc, batches) = batches();
    let insert = written(&doc, |copy| {
        within(copy, &batches[0]).insert(&mut copy.transact_mut(), 50, entry(9, 9));
    });
    within(&doc, &batches[0]).insert(&mut doc.transact_mut(), 0, entry(9, 8));
    let mut state = room_state::build(&doc);
    // The index as it stands once the insert has been taken.
    let resolution = achilles_crdt::resolve_update(&doc, &state.index, &insert).unwrap();
    state.index.commit(resolution.staged().clone());
    let splits = Splits {
        index: &state.index,
        nodes: &state.nodes,
        update: &insert,
    };
    assert_eq!(splits.cost(LIST, None), 0);
}
