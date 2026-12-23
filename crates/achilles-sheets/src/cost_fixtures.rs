//! Documents and updates for the unit tests of the update cost.
#![allow(clippy::unwrap_used, clippy::panic, reason = "tests")]

use achilles_crdt::WireUpdate;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, Doc, Map, Out, ReadTxn, StateVector, Transact, Update,
};

/// The seed with `batches` cell batches of `size` entries. Gives the `cells` list and the batches.
pub(crate) fn sheet(batches: usize, size: usize) -> (Doc, ArrayRef, Vec<ArrayRef>) {
    let doc = achilles_crdt::new_document();
    let sheets = doc.get_or_insert_map("sheets");
    let mut txn = doc.transact_mut();
    txn.apply_update(Update::decode_v1(crate::SEED).unwrap())
        .unwrap();
    let Some(Out::YMap(sheet)) = sheets.get(&txn, "s1") else {
        panic!("the seed's sheet");
    };
    let Some(Out::YArray(cells)) = sheet.get(&txn, "cells") else {
        panic!("the cells list");
    };
    let batches = (0..batches)
        .map(|batch| {
            let entries: Vec<Any> = (0..size).map(|at| entry(batch, at)).collect();
            cells.push_back(&mut txn, ArrayPrelim::from(entries))
        })
        .collect();
    drop(txn);
    (doc, cells, batches)
}

pub(crate) fn entry(batch: usize, at: usize) -> Any {
    Any::from(vec![Any::from(format!("k{batch}x{at}:c1")), 1.into()])
}

/// A second document holding what `doc` holds.
pub(crate) fn copy(doc: &Doc) -> Doc {
    let stored = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let copy = achilles_crdt::new_document();
    let stored = Update::decode_v1(&stored).unwrap();
    copy.transact_mut().apply_update(stored).unwrap();
    copy
}

/// The same list in the document `copy`.
pub(crate) fn within(copy: &Doc, list: &ArrayRef) -> ArrayRef {
    let id = list.as_ref().id();
    ArrayRef::from(id.get_branch(&copy.transact()).unwrap())
}

/// What `edit` writes on a copy, as the update `doc` would be sent.
pub(crate) fn written(doc: &Doc, edit: impl FnOnce(&Doc)) -> WireUpdate {
    let copy = copy(doc);
    let before = copy.transact().state_vector();
    edit(&copy);
    let bytes = copy.transact().encode_state_as_update_v1(&before);
    WireUpdate::decode(&bytes).unwrap()
}
