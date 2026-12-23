//! `SlidesHandler`: the Slides kind's compaction extractor and live-room handler, as far as the
//! grammar goes. What is not built yet refuses: it never says yes unread.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, RootKind, WireUpdate, index_behind_document,
    resolve_update,
};
use achilles_slide_codec::limits::{MAX_DOCUMENT_BYTES, MAX_UPDATE_BYTES};
use uuid::Uuid;
use yrs::Doc;

use crate::room_state::{SlidesRoomState, Staged};
use crate::schema::DECLARED;
use crate::{grammar, room_state, validate};

/// The Slides handler. The server does not register it yet.
#[derive(Debug, Default)]
pub struct SlidesHandler;

impl SlidesHandler {
    pub fn new() -> Self {
        Self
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
    /// resolves the places and runs the grammar. Nothing is applied on an error and the committed
    /// state still matches the document.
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
        // The first content, the counts and the cost bound are checked here once built.
        let mut resolution = resolve_update(doc, &state.index, update)?;
        let additions = grammar::check_wire(&state.index, &state.structure, update, &resolution)?;
        state.staged = Some(Staged {
            places: resolution.take_staged(),
            additions,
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
        validate::validate_changes(doc, changes, state)
    }

    /// The blob check is not built yet, so no picture is taken: only an empty set passes.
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
