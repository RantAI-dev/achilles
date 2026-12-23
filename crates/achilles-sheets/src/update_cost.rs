//! The limit on what one update may cost to apply while the room is held (docs/sheets.md). The
//! count is achilles-crdt's, and a Sheet says what a split copies.

use achilles_crdt::{
    HandlerViolation, NominalPlace, Resolution, StagedBlocks, Wid, WireUpdate, check_update_cost,
};
use yrs::Doc;

use crate::room_state::{SheetsRoomState, block_index, encoded};
use crate::schema::Node;
use crate::test_support::count_steps;

/// The most one update may cost, in copied items. A transaction of the size docs/sheets.md
/// promises in W4 stays below it in the largest document.
const MAX_UPDATE_COST: u64 = 1 << 26;
/// An index this far above the document is built again before an update is refused.
const DRIFT_RECOUNT: usize = 1_000;

pub(crate) fn check(
    doc: &Doc,
    state: &mut SheetsRoomState,
    update: &WireUpdate,
    resolution: &Resolution,
) -> Result<StagedBlocks, HandlerViolation> {
    if let Some(staged) = count(state, update, resolution) {
        return Ok(staged);
    }
    if state.block_index.drift() < DRIFT_RECOUNT {
        return Err(HandlerViolation::TooManyNodes);
    }
    let wire = encoded(doc).map_err(|_| HandlerViolation::Structural)?;
    count_steps(wire.iter_blocks().count());
    state.block_index = block_index(doc, &wire)?;
    count(state, update, resolution).ok_or(HandlerViolation::TooManyNodes)
}

fn count(
    state: &SheetsRoomState,
    update: &WireUpdate,
    resolution: &Resolution,
) -> Option<StagedBlocks> {
    check_update_cost(
        &state.block_index,
        &state.index,
        update,
        resolution,
        MAX_UPDATE_COST,
        |id| copied(state, id),
    )
    .ok()
}

/// A block of a batch holds at most the live items of the batch. Any other block holds one.
fn copied(state: &SheetsRoomState, id: Wid) -> u64 {
    let Some(NominalPlace::Child { parent, .. }) = state.index.nominal_at(id) else {
        return 1;
    };
    match state.nodes.get(&parent) {
        Some(slot) if matches!(slot.node, Node::Batch { .. }) => slot.len.into(),
        _ => 1,
    }
}

#[cfg(test)]
mod tests;
