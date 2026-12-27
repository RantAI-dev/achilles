//! What one applied change must satisfy. The check before the apply refused everything a block can
//! show; here the staged structure is committed, what was deleted is dropped, every touched thing
//! must still have its required keys, which only the applied document can say, and no count may
//! have grown past its limit.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_crdt::{BlockLimits, Changes, HandlerViolation, Wid};
use uuid::Uuid;
use yrs::branch::BranchID;
use yrs::{Doc, IdSet, Map, MapRef, ReadTxn, Transact};

use crate::counts::Touched;
use crate::room_state::SlidesRoomState;
use crate::schema::{DECLARED, Node};
use crate::test_support::count_steps;

/// Every error poisons the state, so a caller that does not rebuild it is refused at its next
/// check instead of reading half-updated structure.
pub(crate) fn validate_changes(
    doc: &Doc,
    changes: &Changes,
    state: &mut (dyn Any + Send),
    limits: BlockLimits,
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let state = state
        .downcast_mut::<SlidesRoomState>()
        .ok_or(HandlerViolation::Structural)?;
    let result = validate(doc, changes, state, limits);
    if result.is_err() {
        state.poisoned = true;
    }
    result
}

fn validate(
    doc: &Doc,
    changes: &Changes,
    state: &mut SlidesRoomState,
    limits: BlockLimits,
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let declared = |name: &String| DECLARED.iter().any(|(root, _)| *root == name);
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

    let added = staged.additions.structure;
    let mut touched = Touched::new(&added);
    touched
        .changed
        .extend(changes.changed.iter().filter_map(|branch| match branch {
            BranchID::Nested(id) => Some(Wid::from_yrs_id(id)),
            BranchID::Root(_) => None,
        }));
    state.structure.kept.extend(added.kept);
    state.structure.removable.extend(added.removable);
    state.structure.keys.extend(added.keys);
    let gone = forget(state, &changes.deleted);

    let txn = doc.transact();
    for &id in &touched.changed {
        if let Some(node) = state.structure.kept.get(&id) {
            complete(&txn, id, *node)?;
        }
    }
    state
        .counts
        .apply(&txn, &state.structure, &touched, &gone)?;
    drop(txn);
    state.estimate.add(
        doc,
        &mut state.block_index,
        staged.blocks,
        limits,
        count_steps,
    )?;
    Ok(staged.additions.blobs)
}

/// Drops the paragraphs, texts and inline elements the apply deleted, by range lookup, so the
/// cost follows what was deleted and not what is stored. Gives back what it dropped.
fn forget(state: &mut SlidesRoomState, deleted: &IdSet) -> Vec<Wid> {
    let mut gone: Vec<Wid> = Vec::new();
    for (client, ranges) in deleted.iter() {
        for range in ranges.iter().filter(|range| range.start < range.end) {
            let ids = Wid::new(client.get(), range.start)..Wid::new(client.get(), range.end);
            gone.extend(state.structure.removable.range(ids).map(|(id, _)| *id));
        }
    }
    for id in &gone {
        state.structure.removable.remove(id);
    }
    gone
}

/// Whether the thing at `id` has every key it must have. A key that two people changed, or that
/// one deleted, reads as whatever the apply made of it.
fn complete(txn: &impl ReadTxn, id: Wid, node: Node) -> Result<(), HandlerViolation> {
    let mut keys = node.required_keys().peekable();
    if keys.peek().is_none() {
        return Ok(());
    }
    count_steps(1);
    let map = BranchID::get_nested(txn, &id.to_yrs_id())
        .map(MapRef::from)
        .ok_or(HandlerViolation::Structural)?;
    if keys.all(|key| map.get(txn, key).is_some()) {
        Ok(())
    } else {
        Err(HandlerViolation::Structural)
    }
}
