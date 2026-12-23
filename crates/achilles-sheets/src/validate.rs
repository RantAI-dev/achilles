//! What one applied change must satisfy: the limits. The check before the apply already refused
//! everything else, so this commits what it staged and counts what the change touched.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_crdt::{Changes, HandlerViolation, Wid};
use uuid::Uuid;
use yrs::branch::BranchID;
use yrs::{Doc, Transact};

use crate::counts::{self, Roots};
use crate::room_state::{SheetsRoomState, block_index, encoded};
use crate::schema::{NAMES, ORDER, ROOTS, STYLES};
use crate::test_support::{count_block_recount, count_steps};

/// The block limit and how many estimated blocks pass between two recounts.
#[derive(Debug, Clone, Copy)]
pub(crate) struct BlockLimits {
    pub(crate) max: usize,
    pub(crate) recount_interval: usize,
}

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
    check_blocks(doc, state, staged.blocks, limits)
}

/// The estimate grows with every update. Past the limit the document is recounted, at most once
/// per interval, and the change is refused in between.
fn check_blocks(
    doc: &Doc,
    state: &mut SheetsRoomState,
    added: usize,
    limits: BlockLimits,
) -> Result<(), HandlerViolation> {
    state.blocks = state.blocks.saturating_add(added);
    state.since_recount = state.since_recount.saturating_add(added);
    if state.blocks <= limits.max {
        return Ok(());
    }
    if state.since_recount < limits.recount_interval {
        return Err(HandlerViolation::TooManyNodes);
    }
    let wire = encoded(doc).map_err(|_| HandlerViolation::Structural)?;
    let blocks = wire.iter_blocks().count();
    state.block_index = block_index(doc, &wire)?;
    count_block_recount();
    count_steps(blocks);
    state.blocks = blocks;
    state.since_recount = 0;
    if blocks > limits.max {
        return Err(HandlerViolation::TooManyNodes);
    }
    Ok(())
}
