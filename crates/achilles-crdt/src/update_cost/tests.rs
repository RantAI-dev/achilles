#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

use std::sync::{Arc, Mutex};

use yrs::updates::decoder::Decode;
use yrs::{ClientID, Doc, IdSet, ReadTxn, StateVector, Transact, Update, WriteTxn};

use super::index::Left;
use super::*;
use crate::places::{resolve_build, resolve_update};

mod born_deleted;
mod drift;
mod joins;
mod model;
mod reach;
mod terms;
mod walked;

#[path = "../../tests/support/encoder.rs"]
mod encoder;

/// The items the tests answer for a cut of any stored block.
const COPIED: u64 = 100;

fn document(client: u64) -> Doc {
    let mut options = yrs::Options::with_client_id(ClientID::new(client));
    options.offset_kind = yrs::OffsetKind::Utf16;
    Doc::with_options(options)
}

fn state_of(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// Applies the update and gives what the apply deleted.
fn apply(doc: &Doc, bytes: &[u8]) -> IdSet {
    let update = Update::decode_v1(bytes).unwrap();
    let mut txn = doc.transact_mut();
    txn.apply_update(update).unwrap();
    txn.commit();
    txn.delete_set().clone()
}

/// A copy of `doc` that writes as `client`.
fn copy(doc: &Doc, client: u64) -> Doc {
    let other = document(client);
    apply(&other, &state_of(doc));
    other
}

/// The updates `doc` sends for its own transactions.
fn sent(doc: &Doc) -> Arc<Mutex<Vec<Vec<u8>>>> {
    let queue = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&queue);
    doc.observe_update_v1("sent", move |_, event| {
        sink.lock().unwrap().push(event.update.clone());
    })
    .unwrap();
    queue
}

/// The update of the one transaction `edit` makes on a copy of `doc` that writes as `client`.
fn written(doc: &Doc, client: u64, edit: impl FnOnce(&Doc, &mut yrs::TransactionMut)) -> Vec<u8> {
    let other = copy(doc, client);
    let queue = sent(&other);
    edit(&other, &mut other.transact_mut());
    let mut queue = queue.lock().unwrap();
    assert_eq!(queue.len(), 1);
    queue.pop().unwrap()
}

struct Room {
    doc: Doc,
    places: PlaceIndex,
    blocks: BlockIndex,
}

impl Room {
    fn load(doc: Doc) -> Self {
        let wire = WireUpdate::decode(&state_of(&doc)).unwrap();
        let (places, resolution) = resolve_build(&doc, &wire).unwrap();
        let blocks = BlockIndex::build(&wire, &resolution);
        Self {
            doc,
            places,
            blocks,
        }
    }

    fn check(&self, bytes: &[u8], limit: u64) -> Result<StagedBlocks, UpdateTooCostly> {
        let wire = WireUpdate::decode(bytes).unwrap();
        let resolution = resolve_update(&self.doc, &self.places, &wire).unwrap();
        check_update_cost(
            &self.blocks,
            &self.places,
            &wire,
            &resolution,
            limit,
            |_| COPIED,
        )
    }

    /// What the update costs.
    fn cost(&self, bytes: &[u8]) -> u64 {
        self.check(bytes, u64::MAX / 32).unwrap().cost
    }

    fn take(&mut self, bytes: &[u8]) {
        let staged = self.check(bytes, u64::MAX / 32).unwrap();
        let wire = WireUpdate::decode(bytes).unwrap();
        let mut resolution = resolve_update(&self.doc, &self.places, &wire).unwrap();
        let deleted = apply(&self.doc, bytes);
        self.places.commit(resolution.take_staged());
        self.blocks.commit(staged, &deleted);
    }

    /// The blocks the index holds of one client.
    fn listed(&self, client: u64) -> u64 {
        self.blocks.clients[&client].starts.len() as u64
    }
}
