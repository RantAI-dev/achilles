//! `SheetsHandler`: the Sheets kind's compaction extractor and live-room handler. Each trait
//! method delegates to the module that owns its rule.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, PlaceIndex, RootKind, WireUpdate,
    resolve_update,
};
use achilles_sheet_codec::limits::{
    BLOCK_RECOUNT_INTERVAL, BLOCKS_PER_DELETE_RANGE, BLOCKS_PER_UPDATE_BLOCK, MAX_BLOCKS,
    MAX_DOCUMENT_BYTES, MAX_UPDATE_BYTES,
};
use uuid::Uuid;
use yrs::{Doc, ReadTxn, Transact};

use crate::room_state::{SheetsRoomState, Staged};
use crate::schema::ROOTS;
use crate::validate::BlockLimits;
use crate::{grammar, room_state, search_text, seed, update_cost, validate};

/// The Sheets handler. Registered on the store for `AssetKind::Sheet`, and on the room manager.
#[derive(Debug)]
pub struct SheetsHandler {
    blocks: BlockLimits,
}

impl Default for SheetsHandler {
    fn default() -> Self {
        Self::new()
    }
}

impl SheetsHandler {
    /// The handler with the limits of `achilles_sheet_codec::limits`.
    pub fn new() -> Self {
        Self {
            blocks: BlockLimits {
                max: MAX_BLOCKS,
                recount_interval: BLOCK_RECOUNT_INTERVAL,
            },
        }
    }

    /// The handler with a small block limit, so the tests reach it with a small document.
    /// `recount_interval` is the estimated blocks that must pass between two recounts; the first
    /// recount needs none to have passed.
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_block_limits(max_blocks: usize, recount_interval: usize) -> Self {
        Self {
            blocks: BlockLimits {
                max: max_blocks,
                recount_interval,
            },
        }
    }

    /// The block limit and the recount interval in force.
    #[cfg(any(test, feature = "test-support"))]
    pub fn block_limits(&self) -> (usize, usize) {
        (self.blocks.max, self.blocks.recount_interval)
    }
}

impl CompactionExtractor for SheetsHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Sheet
    }

    /// The searchable text: per sheet in tab order its name, then the literal texts and numbers of
    /// the grid in row then column order, a tab between cells of a row and a newline between rows.
    /// Formulas and booleans are left out. Cut at 1 MiB on a character boundary.
    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        search_text::extract(doc)
    }
}

impl CrdtAssetHandler for SheetsHandler {
    fn limits(&self) -> HandlerLimits {
        HandlerLimits {
            max_update_bytes: MAX_UPDATE_BYTES,
            max_document_bytes: MAX_DOCUMENT_BYTES,
        }
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        &ROOTS
    }

    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send> {
        Box::new(room_state::build(doc))
    }

    /// Drops any staged set a previous check left uncommitted, refuses a poisoned room, then
    /// checks the seed rule, resolves the places and runs the grammar. Nothing is applied on an
    /// error and the committed state still matches the document.
    fn check_update(
        &self,
        doc: &Doc,
        update: &WireUpdate,
        state: &mut (dyn Any + Send),
    ) -> Result<(), HandlerViolation> {
        let state = state
            .downcast_mut::<SheetsRoomState>()
            .ok_or(HandlerViolation::Structural)?;
        let leftover = state.staged.take().is_some();
        if state.poisoned {
            return Err(HandlerViolation::Structural);
        }
        if leftover && index_behind_document(doc, &state.index) {
            state.poisoned = true;
            return Err(HandlerViolation::Structural);
        }
        seed::check(state.empty, &state.index, update)?;
        let mut resolution = resolve_update(doc, &state.index, update)?;
        let additions = grammar::check_wire(
            &state.index,
            &state.nodes,
            &state.sheet_ids,
            update,
            &resolution,
        )?;
        let cost = update_cost::check(doc, state, update, &resolution)?;
        let ranges: usize = update
            .delete_set
            .iter()
            .map(|client| client.ranges.len())
            .sum();
        state.staged = Some(Staged {
            places: resolution.take_staged(),
            additions,
            index: cost,
            blocks: update
                .iter_blocks()
                .count()
                .saturating_mul(BLOCKS_PER_UPDATE_BLOCK)
                .saturating_add(ranges.saturating_mul(BLOCKS_PER_DELETE_RANGE)),
        });
        Ok(())
    }

    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        validate::validate_changes(doc, changes, state, self.blocks)
    }

    /// A sheet references no blob, so only an empty set is one of the organization's.
    fn check_blobs<'a>(
        &'a self,
        _org_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        let answer = if ids.is_empty() {
            Ok(())
        } else {
            Err(BlobCheckError::NotInOrg)
        };
        Box::pin(std::future::ready(answer))
    }
}

/// Whether the applied document holds clocks the committed index does not. That happens only
/// when an apply landed without its validation committing, so the state can no longer be trusted
/// to seat the next update.
fn index_behind_document(doc: &Doc, index: &PlaceIndex) -> bool {
    let txn = doc.transact();
    txn.state_vector()
        .iter()
        .any(|(client, clock)| index.known_clock(client.get()) < *clock)
}
