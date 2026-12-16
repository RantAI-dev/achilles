//! The extractor of one asset kind: turns a merged document into searchable text and the blobs it
//! references. Registered per kind on the store; an asset without one is never compacted.

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

/// Turns a merged Yjs document into text and the blob ids its content references.
pub trait CompactionExtractor: Send + Sync {
    /// The asset kind this extractor handles.
    fn kind(&self) -> AssetKind;
    /// Reads the merged document. A failure leaves the asset uncompacted.
    fn extract(&self, doc: &yrs::Doc) -> Result<ExtractedContent, ExtractError>;
}

/// What an extractor reads from a document.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExtractedContent {
    /// The searchable text. It is not written to the outbox.
    pub text: String,
    /// The blobs the content references. Each one is pinned by the new snapshot.
    pub blob_ids: BTreeSet<Uuid>,
}

/// An extractor failure. The text is for the server log only.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("extraction failed: {0}")]
pub struct ExtractError(pub String);
