//! The limit on what one update may cost to apply while the room is held. The count is
//! achilles-crdt's, and Slides says what a split copies.

use achilles_crdt::{
    HandlerViolation, NominalPlace, Resolution, StagedBlocks, Wid, WireUpdate, check_update_cost,
};
use yrs::Doc;

use crate::room_state::SlidesRoomState;
use crate::schema::Node;

/// The most one update may cost, in copied items. What docs/slides.md lets a client send stays
/// below it in the largest document.
pub(crate) const MAX_UPDATE_COST: u64 = 1 << 26;

pub(crate) fn check(
    doc: &Doc,
    state: &mut SlidesRoomState,
    update: &WireUpdate,
    resolution: &Resolution,
    limit: u64,
) -> Result<StagedBlocks, HandlerViolation> {
    if let Some(staged) = count(state, update, resolution, limit) {
        return Ok(staged);
    }
    if state.block_index.recount(doc)?.is_none() {
        return Err(HandlerViolation::TooCostly);
    }
    count(state, update, resolution, limit).ok_or(HandlerViolation::TooCostly)
}

fn count(
    state: &SlidesRoomState,
    update: &WireUpdate,
    resolution: &Resolution,
    limit: u64,
) -> Option<StagedBlocks> {
    check_update_cost(
        &state.block_index,
        &state.index,
        update,
        resolution,
        limit,
        |id| copied(state, id),
    )
    .ok()
}

/// A block of a paragraph's text holds at most the units of the paragraph. Any other block holds
/// one item.
fn copied(state: &SlidesRoomState, id: Wid) -> u64 {
    let Some(NominalPlace::Child { parent, .. }) = state.index.nominal_at(id) else {
        return 1;
    };
    match state.structure.node(parent) {
        Some(Node::Text { paragraph }) => state.counts.units(paragraph).max(1) as u64,
        _ => 1,
    }
}
