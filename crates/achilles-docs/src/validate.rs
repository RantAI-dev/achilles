//! What one applied Docs change must satisfy (W4-3 PR A, plans items 4 and 5). The root may change
//! only at its declared name and only through its children; each changed top-level block is
//! converted and checked by the codec; the node total is kept in the room state.

use std::any::Any;
use std::collections::{BTreeMap, BTreeSet, HashSet};

use achilles_crdt::{Changes, HandlerViolation, PathSeg};
use achilles_doc_codec::{
    Violation, ViolationKind, Violations, YNode, blob_refs_y, validate_y_element, y_stats,
};
use uuid::Uuid;
use yrs::{Doc, ID, ReadTxn, Transact, XmlFragment};

use crate::ROOT;
use crate::convert::{ConvertError, block_at, block_ids};
use crate::room_state::DocsRoomState;

/// The most top-level blocks a root may hold (`maxTopLevelBlockNodesLocal`).
const MAX_TOP_LEVEL_BLOCKS: u32 = 40_000;
/// The most nodes a whole document may hold (`maxNodesLocal`).
const MAX_NODES: usize = 200_000;

/// Validates the change `changes` that was just applied to `doc`, and brings `state` up to date.
/// Returns the blob ids the changed blocks reference. The state may be half updated when this
/// returns an error; the room rebuilds it after any violation.
pub(crate) fn validate_changes(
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
    let mut blocks_touched = BTreeSet::new();
    let mut root_touched = false;
    for path in &changes.paths {
        if path.root.as_str() != ROOT {
            return Err(HandlerViolation::Structural);
        }
        match path.path.first() {
            None => {
                // An attribute or map key on the root itself is not a block.
                if path.keys_changed {
                    return Err(HandlerViolation::Structural);
                }
                root_touched = true;
            }
            Some(PathSeg::Index(index)) => {
                blocks_touched.insert(*index);
            }
            Some(PathSeg::Key(_)) => return Err(HandlerViolation::Structural),
        }
    }

    let txn = doc.transact();
    let Some(fragment) = txn.get_xml_fragment(ROOT) else {
        return Err(HandlerViolation::Structural);
    };
    let len = fragment.len(&txn);
    if len > MAX_TOP_LEVEL_BLOCKS {
        return Err(HandlerViolation::TooManyTopLevelBlocks);
    }

    let mut blobs = BTreeSet::new();
    let mut converted: BTreeMap<u32, YNode> = BTreeMap::new();
    for index in blocks_touched {
        if index >= len {
            continue;
        }
        let block = match block_at(&fragment, index, &txn) {
            Ok(Some(block)) => block,
            Ok(None) => continue,
            Err(error) => return Err(convert_violation(error)),
        };
        validate_block(&block.node)?;
        for id in blob_refs_y(std::slice::from_ref(&block.node)) {
            blobs.insert(Uuid::parse_str(&id).map_err(|_| HandlerViolation::Structural)?);
        }
        let count = y_stats(std::slice::from_ref(&block.node)).nodes;
        let previous = state.blocks.insert(block.id, count).unwrap_or(0);
        state.total = state.total.saturating_sub(previous) + count;
        converted.insert(index, block.node);
    }

    // A text inside a block may not carry attributes: a key change on one is refused here, because
    // the converter reads only its runs. An element's keys were already checked by the codec.
    for path in &changes.paths {
        if path.keys_changed && is_text(node_at(&converted, &path.path)) {
            return Err(HandlerViolation::Structural);
        }
    }

    if root_touched {
        let present: HashSet<ID> = block_ids(&fragment, &txn).into_iter().collect();
        let DocsRoomState { blocks, total, .. } = state;
        blocks.retain(|id, count| {
            let keep = present.contains(id);
            if !keep {
                *total = total.saturating_sub(*count);
            }
            keep
        });
    }

    if state.total > MAX_NODES {
        return Err(HandlerViolation::TooManyNodes);
    }
    Ok(blobs)
}

fn validate_block(node: &YNode) -> Result<(), HandlerViolation> {
    validate_y_element(node, Some("doc"), 1).map_err(|Violations(list)| violation_of(&list))
}

/// The reason for a codec failure. A structural rule outranks a limit; otherwise the first limit
/// reached names the failure.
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

/// The converted node a changed path names, or `None` when the path names no converted node: its
/// block was removed, or the block was not among this change's blocks.
fn node_at<'a>(blocks: &'a BTreeMap<u32, YNode>, path: &[PathSeg]) -> Option<&'a YNode> {
    let (first, rest) = path.split_first()?;
    let PathSeg::Index(index) = first else {
        return None;
    };
    let mut node = blocks.get(index)?;
    for segment in rest {
        let PathSeg::Index(child) = segment else {
            return None;
        };
        match node {
            YNode::Element { children, .. } => {
                node = children.get(usize::try_from(*child).ok()?)?;
            }
            _ => return None,
        }
    }
    Some(node)
}

fn is_text(node: Option<&YNode>) -> bool {
    matches!(node, Some(YNode::Text { .. }))
}
