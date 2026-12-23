//! The bound on the blocks of a live document: an upper estimate that grows with every update and
//! is recounted only when it passes the limit.

use yrs::{Doc, ReadTxn, StateVector, Transact};

use crate::handler::HandlerViolation;
use crate::places::resolve_build;
use crate::update_cost::BlockIndex;
use crate::wire::{WireError, WireUpdate};

/// Blocks the estimate adds per block of an update.
const PER_UPDATE_BLOCK: usize = 3;
/// Blocks the estimate adds per delete range of an update.
const PER_DELETE_RANGE: usize = 2;

/// The block limit and how many estimated blocks pass between two recounts.
#[derive(Debug, Clone, Copy)]
pub struct BlockLimits {
    pub max: usize,
    pub recount_interval: usize,
}

/// What a room keeps of the blocks of its document.
#[derive(Debug)]
pub struct BlockEstimate {
    /// An upper estimate of the document's blocks.
    blocks: usize,
    /// Estimated blocks added since the last recount.
    since_recount: usize,
}

impl BlockEstimate {
    /// The estimate of a document that holds `blocks`, so the first recount waits for nothing.
    pub fn new(blocks: usize) -> Self {
        Self {
            blocks,
            since_recount: usize::MAX,
        }
    }

    /// The blocks `update` adds to the estimate.
    pub fn of_update(update: &WireUpdate) -> usize {
        let ranges: usize = update
            .delete_set
            .iter()
            .map(|client| client.ranges.len())
            .sum();
        update
            .iter_blocks()
            .count()
            .saturating_mul(PER_UPDATE_BLOCK)
            .saturating_add(ranges.saturating_mul(PER_DELETE_RANGE))
    }

    /// Adds what one applied update may hold. Past the limit the document is recounted, at most
    /// once per interval, and the change is refused in between. A recount also builds
    /// `block_index` again and hands `recounted` the blocks it read.
    pub fn add(
        &mut self,
        doc: &Doc,
        block_index: &mut BlockIndex,
        added: usize,
        limits: BlockLimits,
        recounted: impl FnOnce(usize),
    ) -> Result<(), HandlerViolation> {
        self.blocks = self.blocks.saturating_add(added);
        self.since_recount = self.since_recount.saturating_add(added);
        if self.blocks <= limits.max {
            return Ok(());
        }
        if self.since_recount < limits.recount_interval {
            return Err(HandlerViolation::TooManyNodes);
        }
        let (index, blocks) = read_block_index(doc)?;
        *block_index = index;
        recounted(blocks);
        self.blocks = blocks;
        self.since_recount = 0;
        if blocks > limits.max {
            return Err(HandlerViolation::TooManyNodes);
        }
        Ok(())
    }
}

/// The whole document as one update.
pub fn encoded_document(doc: &Doc) -> Result<WireUpdate, WireError> {
    let bytes = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    WireUpdate::decode(&bytes)
}

/// The block index of `doc` as it stands, and the blocks read to build it. It encodes and reads
/// the whole document, so a caller does this rarely.
pub(crate) fn read_block_index(doc: &Doc) -> Result<(BlockIndex, usize), HandlerViolation> {
    let wire = encoded_document(doc).map_err(|_| HandlerViolation::Structural)?;
    let (_, resolution) = resolve_build(doc, &wire)?;
    let index = BlockIndex::build(&wire, &resolution);
    Ok((index, wire.iter_blocks().count()))
}
