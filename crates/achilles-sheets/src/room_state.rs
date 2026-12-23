//! The state a Sheets room keeps between applies: where every stored item sits, the structure by
//! item id, the counts the limits are about, and the block estimate. It is built by encoding the
//! loaded document and running the grammar of a live update over it, so a stored document that
//! breaks a rule poisons the room instead of being trusted.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use achilles_crdt::{
    BlockEstimate, BlockIndex, PlaceIndex, StagedBlocks, StagedPlaces, Wid, resolve_build,
};
use yrs::{Doc, Transact};

use crate::counts::{self, Roots, Totals};
use crate::grammar::{self, Additions};
use crate::schema::Node;

/// The names update_cost.rs reads them by.
pub(crate) use achilles_crdt::{build_block_index as block_index, encoded_document as encoded};

/// One piece of stored structure with what is counted in it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Slot {
    pub(crate) node: Node,
    /// The live items of a batch, or the live entries of a merges map.
    pub(crate) len: u32,
    /// Of those, the batches a batch holds. They are never deleted.
    pub(crate) nested: u32,
}

/// What a successful check staged, committed by `validate_changes`.
pub(crate) struct Staged {
    pub(crate) places: StagedPlaces,
    pub(crate) additions: Additions,
    /// The blocks this update adds to the estimate.
    pub(crate) blocks: usize,
    /// What it adds to the block index.
    pub(crate) index: StagedBlocks,
}

pub(crate) struct SheetsRoomState {
    pub(crate) index: PlaceIndex,
    /// The blocks of the document, which the cost of an update is counted from.
    pub(crate) block_index: BlockIndex,
    /// In id order, so a delete range is checked against structure with one lookup.
    pub(crate) nodes: BTreeMap<Wid, Slot>,
    /// The keys of `sheets`.
    pub(crate) sheet_ids: HashSet<Box<str>>,
    pub(crate) totals: Totals,
    /// Ids of `rows` and `cols` of each sheet, by the sheet Map's id.
    pub(crate) axes: BTreeMap<Wid, [u64; 2]>,
    pub(crate) roots: Roots,
    /// An upper estimate of the document's blocks.
    pub(crate) estimate: BlockEstimate,
    /// Whether the document holds nothing yet: it then takes the seed and nothing else.
    pub(crate) empty: bool,
    pub(crate) staged: Option<Staged>,
    /// Set when the stored document breaks a rule. Every later change is refused.
    pub(crate) poisoned: bool,
}

impl SheetsRoomState {
    fn new(index: PlaceIndex) -> Self {
        Self {
            index,
            block_index: BlockIndex::default(),
            nodes: BTreeMap::new(),
            sheet_ids: HashSet::new(),
            totals: Totals::default(),
            axes: BTreeMap::new(),
            roots: Roots::default(),
            estimate: BlockEstimate::new(0),
            empty: true,
            staged: None,
            poisoned: false,
        }
    }

    fn poisoned() -> Self {
        Self {
            poisoned: true,
            ..Self::new(PlaceIndex::empty())
        }
    }
}

/// The state of the document as it stands. A document built with garbage collection skipped, or
/// counting offsets in bytes, is poisoned: the place index relies on both.
pub(crate) fn build(doc: &Doc) -> SheetsRoomState {
    if doc.skip_gc() || doc.offset_kind() != yrs::OffsetKind::Utf16 {
        return SheetsRoomState::poisoned();
    }
    let Ok(wire) = encoded(doc) else {
        return SheetsRoomState::poisoned();
    };
    let Ok((index, resolution)) = resolve_build(doc, &wire) else {
        return SheetsRoomState::poisoned();
    };
    let Ok(additions) = grammar::check_wire(
        &PlaceIndex::empty(),
        &BTreeMap::new(),
        &HashSet::new(),
        &wire,
        &resolution,
    ) else {
        return SheetsRoomState::poisoned();
    };
    let txn = doc.transact();
    let mut state = SheetsRoomState::new(index);
    state.block_index = BlockIndex::build(&wire, &resolution);
    let blocks = wire.iter_blocks().count();
    state.estimate = BlockEstimate::new(blocks);
    state.empty = blocks == 0;
    // A stored document past a limit still loads: a limit refuses only what grows it.
    let _ = counts::apply(&mut state, &txn, additions, BTreeSet::new(), Roots::ALL);
    state
}
