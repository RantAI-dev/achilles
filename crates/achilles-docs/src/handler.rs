//! `DocsHandler`: the Docs kind's compaction extractor and live-room
//! handler. Each trait method delegates to the module that owns its rule.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, RootKind, WireUpdate, resolve_update,
};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::{Doc, ReadTxn, Transact};

use crate::room_state::DocsRoomState;
use crate::room_state::Staged;
use crate::{ROOT, blobs, extract, grammar, room_state, update_cost, validate};

/// The Docs handler. Registered on the store for `AssetKind::Doc`, and on the room manager.
pub struct DocsHandler {
    pool: PgPool,
    cost_limit: u64,
}

impl DocsHandler {
    /// `pool` serves the blob check only. Extraction and validation never reach the database.
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            cost_limit: update_cost::MAX_UPDATE_COST,
        }
    }

    /// A handler that bounds the work of one update at `limit` units, for the tests of a refusal.
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_cost_limit(pool: PgPool, limit: u64) -> Self {
        Self {
            cost_limit: limit,
            ..Self::new(pool)
        }
    }
}

impl CompactionExtractor for DocsHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    /// The text and blob ids of the whole root fragment. Only the depth bound applies, never the
    /// node-count stop, so every document the socket accepted can be extracted.
    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        extract::extract(doc)
    }
}

impl CrdtAssetHandler for DocsHandler {
    fn limits(&self) -> HandlerLimits {
        HandlerLimits {
            max_update_bytes: 1_048_576,
            max_document_bytes: 8_388_608,
        }
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        &[(ROOT, RootKind::XmlFragment)]
    }

    /// The node count of each top-level block, keyed by its yrs item id, and their total.
    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send> {
        Box::new(room_state::build(doc))
    }

    /// Drops any staged set a previous check left uncommitted, refuses a poisoned room,
    /// then resolves and grammar-checks the update and bounds its work. Nothing is applied
    /// on an error and the committed index still matches the document. The document-versus-index clock
    /// comparison runs only when a staged set was left over: that is the only case in
    /// which an apply can have landed without its validation committing the index.
    fn check_update(
        &self,
        doc: &Doc,
        update: &WireUpdate,
        state: &mut (dyn Any + Send),
    ) -> Result<(), HandlerViolation> {
        let state = state
            .downcast_mut::<DocsRoomState>()
            .ok_or(HandlerViolation::Structural)?;
        let leftover = state.staged.is_some();
        state.staged = None;
        state.added_roots.clear();
        if state.poisoned {
            return Err(HandlerViolation::Structural);
        }
        if leftover && index_behind_document(doc, &state.index) {
            state.poisoned = true;
            return Err(HandlerViolation::Structural);
        }
        let mut resolution = resolve_update(doc, &state.index, update)?;
        grammar::check_wire(
            doc,
            &state.index,
            update,
            &resolution,
            grammar::CheckMode::Live,
        )?;
        let blocks = update_cost::check(doc, state, update, &resolution, self.cost_limit)?;
        state.added_roots = resolution.added_roots().to_vec();
        state.staged = Some(Staged {
            places: resolution.take_staged(),
            blocks,
        });
        Ok(())
    }

    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        validate::validate_changes(doc, changes, state)
    }

    /// `SELECT id FROM blobs WHERE org_id = $1 AND id = ANY($2)`, any status. A missing id is
    /// `NotInOrg`. A database error, or a 2 s timeout, is `Unavailable`.
    fn check_blobs<'a>(
        &'a self,
        org_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        Box::pin(blobs::check(&self.pool, org_id, ids))
    }
}

/// Whether the applied document holds clocks the committed index does not. That happens
/// only when an apply landed without its validation committing, so the state can no
/// longer be trusted to seat the next update.
fn index_behind_document(doc: &Doc, index: &achilles_crdt::PlaceIndex) -> bool {
    let txn = doc.transact();
    txn.state_vector()
        .iter()
        .any(|(client, clock)| index.known_clock(client.get()) < *clock)
}
