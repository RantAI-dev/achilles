//! `SlidesHandler`: the Slides kind's compaction extractor and live-room handler, as far as the
//! grammar goes. What is not built yet refuses: it never says yes unread.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BlockEstimate, BlockLimits, BoxFuture, Changes, CompactionExtractor,
    CrdtAssetHandler, ExtractError, ExtractedContent, HandlerLimits, HandlerViolation, RootKind,
    WireUpdate, check_asset_images, check_first_content, check_org_blobs, index_behind_document,
    resolve_update,
};
use achilles_slide_codec::limits::{MAX_BLOCKS, MAX_DOCUMENT_BYTES, MAX_UPDATE_BYTES};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::Doc;

use crate::room_state::{SlidesRoomState, Staged};
use crate::schema::DECLARED;
use crate::{grammar, room_state, update_cost, validate};

/// The estimated blocks that pass between two counts of a document at its block limit.
const BLOCK_RECOUNT_INTERVAL: usize = 30_000;

/// The Slides handler. The server does not register it yet.
#[derive(Debug)]
pub struct SlidesHandler {
    /// Where the pictures registered on a deck are looked up. Without it no picture is taken.
    pool: Option<PgPool>,
    blocks: BlockLimits,
    /// The most one update may cost to apply.
    cost: u64,
}

impl Default for SlidesHandler {
    fn default() -> Self {
        Self::new()
    }
}

impl SlidesHandler {
    /// The handler with the limits of `achilles_slide_codec::limits` and no database, so it
    /// takes no picture.
    pub fn new() -> Self {
        Self {
            pool: None,
            blocks: BlockLimits {
                max: MAX_BLOCKS,
                recount_interval: BLOCK_RECOUNT_INTERVAL,
            },
            cost: update_cost::MAX_UPDATE_COST,
        }
    }

    /// The handler that looks up in `pool` the pictures registered on a deck.
    #[must_use]
    pub fn with_database(pool: PgPool) -> Self {
        Self {
            pool: Some(pool),
            ..Self::new()
        }
    }

    /// The handler with a small block limit, so a test reaches it with a small document.
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_block_limits(max: usize, recount_interval: usize) -> Self {
        Self {
            blocks: BlockLimits {
                max,
                recount_interval,
            },
            ..Self::new()
        }
    }

    /// The handler with a small cost limit, so a test reaches it with a small update.
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_cost_limit(cost: u64) -> Self {
        Self {
            cost,
            ..Self::new()
        }
    }
}

impl CompactionExtractor for SlidesHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Slide
    }

    /// The reading of a deck is not built yet, so it is never compacted.
    fn extract(&self, _doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        Err(ExtractError("slides have no search text yet".into()))
    }
}

impl CrdtAssetHandler for SlidesHandler {
    fn limits(&self) -> HandlerLimits {
        HandlerLimits {
            max_update_bytes: MAX_UPDATE_BYTES,
            max_document_bytes: MAX_DOCUMENT_BYTES,
        }
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        &DECLARED
    }

    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send> {
        Box::new(room_state::build(doc))
    }

    /// Drops any staged set a previous check left uncommitted, refuses a poisoned room, then
    /// checks the seed rule, resolves the places, runs the grammar and counts the cost. Nothing is
    /// applied on an error and the committed state still matches the document.
    fn check_update(
        &self,
        doc: &Doc,
        update: &WireUpdate,
        state: &mut (dyn Any + Send),
    ) -> Result<u64, HandlerViolation> {
        let state = state
            .downcast_mut::<SlidesRoomState>()
            .ok_or(HandlerViolation::Structural)?;
        let leftover = state.staged.take().is_some();
        if state.poisoned {
            return Err(HandlerViolation::Structural);
        }
        if leftover && index_behind_document(doc, &state.index) {
            state.poisoned = true;
            return Err(HandlerViolation::Structural);
        }
        check_first_content(crate::SEED, state.empty, &state.index, update)?;
        let mut resolution = resolve_update(doc, &state.index, update)?;
        let additions = grammar::check_wire(&state.index, &state.structure, update, &resolution)?;
        let cost = update_cost::check(doc, state, update, &resolution, self.cost)?;
        state.staged = Some(Staged {
            places: resolution.take_staged(),
            additions,
            index: cost,
            blocks: BlockEstimate::of_update(update),
        });
        // The cost is not counted yet, and an uncounted update must not pass as an ordinary one.
        Ok(u64::MAX)
    }

    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        validate::validate_changes(doc, changes, state, self.blocks)
    }

    fn check_blobs<'a>(
        &'a self,
        org_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        let Some(pool) = &self.pool else {
            return without_database(ids);
        };
        Box::pin(check_org_blobs(pool, org_id, ids))
    }

    /// A picture must be registered on the very deck that names it.
    fn check_asset_blobs<'a>(
        &'a self,
        org_id: Uuid,
        asset_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        let Some(pool) = &self.pool else {
            return without_database(ids);
        };
        Box::pin(check_asset_images(pool, org_id, asset_id, ids))
    }
}

/// What a handler without a database answers: it never says yes unread.
fn without_database(ids: &BTreeSet<Uuid>) -> BoxFuture<'_, Result<(), BlobCheckError>> {
    let answer = if ids.is_empty() {
        Ok(())
    } else {
        Err(BlobCheckError::NotInOrg)
    };
    Box::pin(std::future::ready(answer))
}
