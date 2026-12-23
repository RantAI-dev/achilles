//! What one applied Docs change must satisfy (W4-3). The update
//! was already checked against the grammar before it was applied; this pass commits what
//! that check staged, removes blocks the delete set took by range lookup, and converts and
//! validates only the top-level blocks the apply touched, by id. The cost of one update
//! depends on the update and the blocks it touches, not on the number of blocks stored.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_crdt::{Changes, HandlerViolation};
use achilles_doc_codec::{
    Violation, ViolationKind, Violations, YNode, blob_refs_y, validate_y_element, y_stats,
};
use uuid::Uuid;
use yrs::branch::BranchID;
use yrs::types::TypeRef;
use yrs::{Doc, ID, ReadTxn, Transact, XmlFragment};

use crate::ROOT;
use crate::convert::{ConvertError, block_by_id};
use crate::room_state::DocsRoomState;

/// The most top-level blocks a root may hold (`maxTopLevelBlockNodesLocal`).
const MAX_TOP_LEVEL_BLOCKS: u32 = 40_000;
/// The most nodes a whole document may hold (`maxNodesLocal`).
const MAX_NODES: usize = 200_000;

/// Commits the staged places, then validates the changed top-level blocks of `doc` and
/// brings `state` up to date. Returns the blob ids those blocks reference. A call without
/// a preceding `check_update` is `Structural`. The staged places commit before the blocks
/// are converted, so the index matches the applied document even when a codec limit then
/// refuses it; the room rebuilds the whole state after any violation regardless. Every
/// error poisons the state, so a caller that forgets that rebuild is refused at the next
/// check instead of reading counts the failed validation left half-updated.
pub(crate) fn validate_changes(
    doc: &Doc,
    changes: &Changes,
    state: &mut (dyn Any + Send),
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let result = validate_changes_inner(doc, changes, state);
    if result.is_err()
        && let Some(state) = state.downcast_mut::<DocsRoomState>()
    {
        state.poisoned = true;
    }
    result
}

fn validate_changes_inner(
    doc: &Doc,
    changes: &Changes,
    state: &mut (dyn Any + Send),
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let state = state
        .downcast_mut::<DocsRoomState>()
        .ok_or(HandlerViolation::Structural)?;
    if state.poisoned
        || !changes.new_roots.is_empty()
        || changes
            .changed_roots
            .iter()
            .any(|root| root.as_str() != ROOT)
    {
        return Err(HandlerViolation::Structural);
    }
    let staged = state.staged.take().ok_or(HandlerViolation::Structural)?;
    let added_roots = std::mem::take(&mut state.added_roots);
    state.index.commit(staged.places);
    state.block_index.commit(staged.blocks, &changes.deleted);

    let txn = doc.transact();
    let len = txn
        .get_xml_fragment(ROOT)
        .map(|fragment| fragment.len(&txn))
        .unwrap_or(0);
    if len > MAX_TOP_LEVEL_BLOCKS {
        return Err(HandlerViolation::TooManyTopLevelBlocks);
    }

    remove_deleted_blocks(state, &changes.deleted);

    // The blocks to revalidate: known top-level blocks among the changed branches, plus
    // the root items this update added. A block the same update added and deleted is dead
    // on arrival and skipped on both sides.
    let mut targets: BTreeSet<ID> = BTreeSet::new();
    for branch_id in &changes.changed {
        if let BranchID::Nested(id) = branch_id
            && state.blocks.contains_key(id)
        {
            targets.insert(*id);
        }
    }
    for id in added_roots {
        let yrs_id = id.to_yrs_id();
        if !changes.deleted.contains(&yrs_id) {
            targets.insert(yrs_id);
        }
    }

    let mut blobs = BTreeSet::new();
    for id in targets {
        let Some(branch) = BranchID::get_nested(&txn, &id) else {
            continue;
        };
        if branch.is_deleted() || !matches!(branch.type_ref(), TypeRef::XmlElement(_)) {
            continue;
        }
        let block = match block_by_id(branch, &txn) {
            Ok(Some(block)) => block,
            Ok(None) => continue,
            Err(error) => return Err(convert_violation(error)),
        };
        validate_block(&block.node)?;
        for blob in blob_refs_y(std::slice::from_ref(&block.node)) {
            blobs.insert(Uuid::parse_str(&blob).map_err(|_| HandlerViolation::Structural)?);
        }
        state.converted += 1;
        let count = y_stats(std::slice::from_ref(&block.node)).nodes;
        let previous = state.blocks.insert(block.id, count).unwrap_or(0);
        state.total = state.total.saturating_sub(previous) + count;
    }

    if state.total > MAX_NODES {
        return Err(HandlerViolation::TooManyNodes);
    }
    Ok(blobs)
}

/// Drops every counted block inside the delete set, by range lookup over the ordered map
/// followed by removal of those ids only. Removing by id keeps the cost proportional to
/// the blocks actually deleted, not to every block stored.
fn remove_deleted_blocks(state: &mut DocsRoomState, deleted: &yrs::IdSet) {
    let mut gone: Vec<ID> = Vec::new();
    for (client, ranges) in deleted.iter() {
        for range in ranges.iter() {
            if range.start >= range.end {
                continue;
            }
            let from = ID::new(*client, range.start);
            let to = ID::new(*client, range.end);
            gone.extend(state.blocks.range(from..to).map(|(id, _)| *id));
        }
    }
    for id in gone {
        if let Some(count) = state.blocks.remove(&id) {
            state.total = state.total.saturating_sub(count);
        }
    }
}

fn validate_block(node: &YNode) -> Result<(), HandlerViolation> {
    validate_y_element(node, Some("doc"), 1).map_err(|Violations(list)| violation_of(&list))
}

/// The reason for a codec failure. A structural rule outranks a limit; otherwise the first
/// limit reached names the failure.
fn violation_of(list: &[Violation]) -> HandlerViolation {
    let mut limit = None;
    for violation in list {
        let mapped = match &violation.kind {
            ViolationKind::TooManyNodes => HandlerViolation::TooManyNodes,
            ViolationKind::TooDeep => HandlerViolation::TooDeep,
            ViolationKind::TextTooLong => HandlerViolation::TextTooLong,
            ViolationKind::TableTooLarge => HandlerViolation::TableTooLarge,
            _ => return HandlerViolation::Structural,
        };
        limit.get_or_insert(mapped);
    }
    limit.unwrap_or(HandlerViolation::Structural)
}

fn convert_violation(error: ConvertError) -> HandlerViolation {
    match error {
        ConvertError::Unsupported => HandlerViolation::Structural,
        ConvertError::TooDeep => HandlerViolation::TooDeep,
    }
}
