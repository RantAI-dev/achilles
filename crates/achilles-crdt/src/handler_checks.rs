//! Checks more than one kind's handler makes on an update and on the state its room keeps.

use yrs::{Doc, ReadTxn, Transact};

use crate::handler::HandlerViolation;
use crate::places::PlaceIndex;
use crate::wire::{WireBlock, WireUpdate};

/// The client that writes the first content of a document.
const SEED_CLIENT: u64 = 1;

/// An empty document takes `seed` as it is and nothing else, and no later update writes new blocks
/// as client 1, so two clients that seed at once send the same items.
pub fn check_first_content(
    seed: &[u8],
    empty: bool,
    index: &PlaceIndex,
    update: &WireUpdate,
) -> Result<(), HandlerViolation> {
    let allowed = if empty {
        (update.delete_set.is_empty() && update.iter_blocks().next().is_none())
            || WireUpdate::decode(seed).is_ok_and(|seed| seed == *update)
    } else {
        update
            .end_clock(SEED_CLIENT)
            .is_none_or(|end| end <= index.known_clock(SEED_CLIENT))
    };
    if allowed {
        Ok(())
    } else {
        Err(HandlerViolation::Structural)
    }
}

/// Whether every new value of `block` is deleted by `update` itself. A live value of a map entry
/// with several values would outlive the entry's later removal.
pub fn multi_value_deleted(index: &PlaceIndex, update: &WireUpdate, block: &WireBlock) -> bool {
    let start = block.id.clock.max(index.known_clock(block.id.client));
    update.range_wholly_deleted(block.id.client, start, block.end_clock())
}

/// Whether the applied document holds clocks the committed index does not. That happens only when
/// an apply landed without its validation committing, so the state can no longer be trusted to
/// seat the next update.
pub fn index_behind_document(doc: &Doc, index: &PlaceIndex) -> bool {
    let txn = doc.transact();
    txn.state_vector()
        .iter()
        .any(|(client, clock)| index.known_clock(client.get()) < *clock)
}
