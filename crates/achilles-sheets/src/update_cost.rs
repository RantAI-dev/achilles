//! The bound on what one update may cost to apply while the room is held, checked before the
//! apply: what its splits copy and move, and what is walked to place its new blocks.

use achilles_crdt::{HandlerViolation, Resolution, WireUpdate};
use yrs::Doc;

use crate::room_state::{SheetsRoomState, encoded};
use crate::split_cost::Splits;
use crate::walk_cost::Places;

/// The most one update may cost, in copied items. A transaction of the size docs/sheets.md
/// promises in W4 stays below it in the largest document.
const MAX_UPDATE_COST: u64 = 1 << 27;

pub(crate) fn check(
    doc: &Doc,
    state: &SheetsRoomState,
    update: &WireUpdate,
    resolution: &Resolution,
) -> Result<(), HandlerViolation> {
    let list = (state.blocks as u64).saturating_add(update.iter_blocks().count() as u64);
    let places = Places::of(&state.index, update, resolution);
    let splits = Splits {
        index: &state.index,
        nodes: &state.nodes,
        update,
    };
    // No place holds more blocks than the document and the update do, so this needs no look.
    let most = splits.cost(list, None).saturating_add(places.most(list));
    if most <= MAX_UPDATE_COST {
        return Ok(());
    }
    // What is already deleted and what each place holds take a walk of the whole document, so only
    // an update that looks too costly pays for it.
    let stored = encoded(doc).map_err(|_| HandlerViolation::Structural)?;
    let cost = splits
        .cost(list, Some(&stored))
        .saturating_add(places.cost(&state.index, &stored));
    if cost <= MAX_UPDATE_COST {
        Ok(())
    } else {
        Err(HandlerViolation::TooManyNodes)
    }
}

#[cfg(test)]
mod tests;
