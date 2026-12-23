//! The state a Docs room keeps between applies (W4-3): the place and block index of the loaded
//! document, what one checked update staged, the node count of each top-level block,
//! and their total. The index is built by encoding the loaded document, decoding those
//! bytes with the wire decoder, and running the same resolution and grammar that check a
//! live update, so a document already holding an undeclared root or a hidden item poisons
//! the room instead of being trusted. The counts are the codec's own rule (`y_stats`), so
//! the room's total is the number `validate_y_fragment` would report.

use std::collections::BTreeMap;

use achilles_crdt::{
    BlockIndex, PlaceIndex, StagedBlocks, StagedPlaces, Wid, WireUpdate, resolve_build,
};
use achilles_doc_codec::y_stats;
use yrs::{Doc, ID, ReadTxn, StateVector, Transact};

use crate::ROOT;
use crate::convert::{Block, fragment_blocks};
use crate::grammar;

/// What a successful check staged, committed by `validate_changes`.
pub(crate) struct Staged {
    pub(crate) places: StagedPlaces,
    /// What the update adds to the block index.
    pub(crate) blocks: StagedBlocks,
}

pub(crate) struct DocsRoomState {
    /// Where every stored clock sits, by client.
    pub(crate) index: PlaceIndex,
    /// The blocks of the document, which the cost of an update is counted from.
    pub(crate) block_index: BlockIndex,
    /// What the last successful `check_update` staged, committed by `validate_changes`.
    /// A staged set that was not committed is dropped at the next check.
    pub(crate) staged: Option<Staged>,
    /// Top-level type items the last successful check added at the root.
    pub(crate) added_roots: Vec<Wid>,
    /// Node count per top-level block, by its item id.
    pub(crate) blocks: BTreeMap<ID, usize>,
    /// The sum of `blocks`.
    pub(crate) total: usize,
    /// Set when the loaded document does not pass the wire decode, the resolution or the
    /// grammar. Every later change is refused.
    pub(crate) poisoned: bool,
    /// Top-level blocks converted by `validate_changes`, for the cost tests: one typed
    /// character in a large document must convert one block, however many blocks there are.
    pub(crate) converted: usize,
}

impl DocsRoomState {
    fn empty() -> Self {
        Self {
            index: PlaceIndex::empty(),
            block_index: BlockIndex::default(),
            staged: None,
            added_roots: Vec::new(),
            blocks: BTreeMap::new(),
            total: 0,
            poisoned: false,
            converted: 0,
        }
    }

    fn poisoned() -> Self {
        Self {
            poisoned: true,
            ..Self::empty()
        }
    }
}

/// The state of the document as it stands. A document without the root is empty. A
/// document built with garbage collection skipped is poisoned: the exact-place rule the
/// index relies on only holds when deleted types are collected at commit. So is one
/// counting offsets in bytes instead of UTF-16 units, which splits surrogate pairs.
pub(crate) fn build(doc: &Doc) -> DocsRoomState {
    if doc.skip_gc() || doc.offset_kind() != yrs::OffsetKind::Utf16 {
        return DocsRoomState::poisoned();
    }
    let bytes = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    let Ok(wire) = WireUpdate::decode(&bytes) else {
        return DocsRoomState::poisoned();
    };
    let Ok((index, resolution)) = resolve_build(doc, &wire) else {
        return DocsRoomState::poisoned();
    };
    if grammar::check_wire(doc, &index, &wire, &resolution, grammar::CheckMode::Build).is_err() {
        return DocsRoomState::poisoned();
    }
    let mut state = DocsRoomState {
        block_index: BlockIndex::build(&wire, &resolution),
        index,
        ..DocsRoomState::empty()
    };
    let txn = doc.transact();
    let Some(fragment) = txn.get_xml_fragment(ROOT) else {
        return state;
    };
    match fragment_blocks(&fragment, &txn) {
        Ok(blocks) => {
            for Block { id, node } in blocks {
                let count = y_stats(std::slice::from_ref(&node)).nodes;
                state.total += count;
                state.blocks.insert(id, count);
            }
            state
        }
        Err(_) => DocsRoomState::poisoned(),
    }
}
