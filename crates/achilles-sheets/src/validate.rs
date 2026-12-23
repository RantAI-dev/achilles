//! What one applied change must satisfy: the limits. The check before the apply already refused
//! everything else, so this commits what it staged and counts what the change touched.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_crdt::{BlockLimits, Changes, HandlerViolation, Wid};
use uuid::Uuid;
use yrs::branch::BranchID;
use yrs::{Doc, Transact};

use crate::counts::{self, Roots};
use crate::room_state::SheetsRoomState;
use crate::schema::{NAMES, ORDER, ROOTS, STYLES};
use crate::test_support::{count_block_recount, count_steps};

/// Every error poisons the state, so a caller that does not rebuild it is refused at its next
/// check instead of reading half-updated counts.
pub(crate) fn validate_changes(
    doc: &Doc,
    changes: &Changes,
    state: &mut (dyn Any + Send),
    limits: BlockLimits,
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let state = state
        .downcast_mut::<SheetsRoomState>()
        .ok_or(HandlerViolation::Structural)?;
    let result = validate(doc, changes, state, limits);
    if result.is_err() {
        state.poisoned = true;
    }
    result.map(|()| BTreeSet::new())
}

fn validate(
    doc: &Doc,
    changes: &Changes,
    state: &mut SheetsRoomState,
    limits: BlockLimits,
) -> Result<(), HandlerViolation> {
    let declared = |name: &String| ROOTS.iter().any(|(root, _)| *root == name);
    if state.poisoned
        || !changes.new_roots.is_empty()
        || !changes.changed_roots.iter().all(declared)
    {
        return Err(HandlerViolation::Structural);
    }
    let staged = state.staged.take().ok_or(HandlerViolation::Structural)?;
    state.empty &= staged.places.ranges.is_empty();
    state.index.commit(staged.places);
    state.block_index.commit(staged.index, &changes.deleted);

    let touched: BTreeSet<Wid> = changes
        .changed
        .iter()
        .filter_map(|branch| match branch {
            BranchID::Nested(id) => Some(Wid::from_yrs_id(id)),
            BranchID::Root(_) => None,
        })
        .collect();
    let changed = |root: &str| changes.changed_roots.iter().any(|name| name == root);
    let roots = Roots {
        order: changed(ORDER),
        styles: changed(STYLES),
        names: changed(NAMES),
    };
    counts::apply(state, &doc.transact(), staged.additions, touched, roots)?;
    state
        .estimate
        .add(doc, &mut state.block_index, staged.blocks, limits, |read| {
            count_block_recount();
            count_steps(read);
        })
}
