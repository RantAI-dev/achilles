//! The state a Slides room keeps between applies: where every stored item sits and the structure
//! by item id. It is built by running the grammar of a live update over the stored document, so a
//! document that breaks a rule poisons the room instead of being trusted.

use achilles_crdt::{
    BlockEstimate, BlockIndex, PlaceIndex, StagedBlocks, StagedPlaces, encoded_document,
    resolve_build,
};
use yrs::{Doc, Transact};

use crate::counts::{Counts, Touched};
use crate::grammar::{self, Additions};
use crate::schema::Structure;

/// What a successful check staged, committed by `validate_changes`.
pub(crate) struct Staged {
    pub(crate) places: StagedPlaces,
    pub(crate) additions: Additions,
    /// The blocks this update adds to the estimate.
    pub(crate) blocks: usize,
    /// What it adds to the block index.
    pub(crate) index: StagedBlocks,
}

pub(crate) struct SlidesRoomState {
    pub(crate) index: PlaceIndex,
    pub(crate) structure: Structure,
    /// The counts the limits are about.
    pub(crate) counts: Counts,
    /// The blocks of the document, which the cost of an update is counted from.
    pub(crate) block_index: BlockIndex,
    /// An upper estimate of the document's blocks.
    pub(crate) estimate: BlockEstimate,
    /// Whether the document holds nothing yet: it then takes the seed and nothing else.
    pub(crate) empty: bool,
    pub(crate) staged: Option<Staged>,
    /// Set when the stored document breaks a rule. Every later change is refused.
    pub(crate) poisoned: bool,
}

impl SlidesRoomState {
    fn new(index: PlaceIndex) -> Self {
        Self {
            index,
            structure: Structure::default(),
            counts: Counts::default(),
            block_index: BlockIndex::default(),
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
pub(crate) fn build(doc: &Doc) -> SlidesRoomState {
    if doc.skip_gc() || doc.offset_kind() != yrs::OffsetKind::Utf16 {
        return SlidesRoomState::poisoned();
    }
    let Ok(wire) = encoded_document(doc) else {
        return SlidesRoomState::poisoned();
    };
    let Ok((index, resolution)) = resolve_build(doc, &wire) else {
        return SlidesRoomState::poisoned();
    };
    let empty = Structure::default();
    let Ok(additions) = grammar::check_wire(&PlaceIndex::empty(), &empty, &wire, &resolution)
    else {
        return SlidesRoomState::poisoned();
    };
    let mut state = SlidesRoomState::new(index);
    state.block_index = BlockIndex::build(&wire, &resolution);
    let blocks = wire.iter_blocks().count();
    state.estimate = BlockEstimate::new(blocks);
    state.empty = blocks == 0;
    let touched = Touched::new(&additions.structure);
    state.structure = additions.structure;
    // A stored document past a limit still loads: a limit refuses only what grows it.
    let _ = state
        .counts
        .apply(&doc.transact(), &state.structure, &touched, &[]);
    state
}
