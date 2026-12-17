//! `DocsHandler` (W4-3 PR A, plan items 4 to 7): the Docs kind's compaction extractor and live-room
//! handler. Each trait method delegates to the module that owns its rule.

use std::any::Any;
use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, RootKind,
};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::Doc;

use crate::{ROOT, blobs, extract, room_state, validate};

/// The Docs handler. Registered on the store for `AssetKind::Doc`, and on the room manager.
pub struct DocsHandler {
    pool: PgPool,
}

impl DocsHandler {
    /// `pool` serves the blob check only. Extraction and validation never reach the database.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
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
