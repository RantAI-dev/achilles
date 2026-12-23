//! The bound on the work of one update (docs/realtime.md). The count is achilles-crdt's, and a
//! Doc says what a split copies.

use achilles_crdt::{
    HandlerViolation, NominalPlace, PlaceIndex, Resolution, StagedBlocks, Wid, WireUpdate,
    check_update_cost,
};
use yrs::branch::BranchID;
use yrs::types::TypeRef;
use yrs::{Doc, ReadTxn, Text, Transact, XmlTextRef};

use crate::room_state::DocsRoomState;

/// The most one update may cost, in copied items. What one user action of an editor sends stays
/// below it in the largest document.
pub(crate) const MAX_UPDATE_COST: u64 = 1 << 27;

pub(crate) fn check(
    doc: &Doc,
    state: &mut DocsRoomState,
    update: &WireUpdate,
    resolution: &Resolution,
    limit: u64,
) -> Result<StagedBlocks, HandlerViolation> {
    if let Some(staged) = count(doc, state, update, resolution, limit) {
        return Ok(staged);
    }
    if state.block_index.recount(doc)?.is_none() {
        return Err(HandlerViolation::TooCostly);
    }
    count(doc, state, update, resolution, limit).ok_or(HandlerViolation::TooCostly)
}

fn count(
    doc: &Doc,
    state: &DocsRoomState,
    update: &WireUpdate,
    resolution: &Resolution,
    limit: u64,
) -> Option<StagedBlocks> {
    let txn = doc.transact();
    check_update_cost(
        &state.block_index,
        &state.index,
        update,
        resolution,
        limit,
        |id| copied(&txn, &state.index, id),
    )
    .ok()
}

/// A block of a text holds at most the text, which a split of it copies. An element holds one
/// item, which nothing splits.
fn copied(txn: &impl ReadTxn, places: &PlaceIndex, id: Wid) -> u64 {
    let Some(NominalPlace::Child { parent, .. }) = places.nominal_at(id) else {
        return 0;
    };
    match BranchID::get_nested(txn, &parent.to_yrs_id()) {
        Some(branch) if matches!(branch.type_ref(), TypeRef::XmlText) => {
            XmlTextRef::from(branch).len(txn).into()
        }
        _ => 0,
    }
}
