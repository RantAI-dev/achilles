//! The per-kind handler contract (W4-3 PR A). A handler checks each update of a live room before
//! the room stores and broadcasts it, and bounds the document the room builds. achilles-docs
//! implements it for Docs. The `todo!()` bodies here are contract stubs: the build replaces them,
//! and the tests in `tests/handler.rs` and in `achilles-docs/tests/` fail until it does.
#![allow(
    clippy::todo,
    unused_variables,
    reason = "contract stubs: each todo!() body is replaced by the build"
)]

use std::any::Any;
use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;

use uuid::Uuid;
use yrs::{Doc, Update};

use crate::extract::CompactionExtractor;

/// A boxed future that borrows from `'a`. Local, so the crate needs no `futures` dependency.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The size limits of one kind's updates and of the merged document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HandlerLimits {
    /// The largest single update, in bytes. A larger update is refused before it is applied.
    pub max_update_bytes: usize,
    /// The largest merged document, in bytes. An update that would pass it is refused.
    pub max_document_bytes: usize,
}

/// The shape a declared root is read as. yrs gives a root the type it is first asked for, so the
/// recorder asks for each declared root by this kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootKind {
    XmlFragment,
    Map,
    Array,
    Text,
}

/// Why a handler refuses a change. Carries no document content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandlerViolation {
    /// A structural rule failed: a root, node, mark, attribute, URL or blob reference the schema
    /// forbids, or a shape the handler does not read (a map, an `Any` child, a subdocument).
    Structural,
    /// The document passes its node count limit.
    TooManyNodes,
    /// The root has more top-level blocks than the limit.
    TooManyTopLevelBlocks,
    /// A text run is longer than the limit.
    TextTooLong,
    /// A table has more rows or columns than the limit.
    TableTooLarge,
    /// Nesting is deeper than the limit.
    TooDeep,
}

/// Why a blob check fails.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobCheckError {
    /// At least one id is not a blob of the organization: another organization's blob, or none.
    NotInOrg,
    /// The check could not finish (a database error or its timeout). This is not a refusal of the
    /// content: the room closes the sender and reloads.
    Unavailable,
}

/// Why an update did not apply cleanly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ApplyError {
    /// The update leaves blocks or deletes whose predecessors are missing: yrs holds them pending.
    #[error("update leaves pending blocks")]
    Pending,
    /// yrs refused the update.
    #[error("update refused")]
    Refused,
}

/// What one recorded apply touched.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Changes {
    /// The event targets, in the order the events fired, without duplicates. Each event adds its
    /// target's path. A list-like target (a fragment, an element's children, an array) also adds
    /// each inserted position as `path + [Index(i)]`, after the target.
    pub paths: Vec<ChangedPath>,
    /// The root of every changed branch, declared or not, sorted and without duplicates.
    pub changed_roots: Vec<String>,
    /// The roots present after the apply and absent before it, sorted. `start` creates the declared
    /// roots, so a declared root is never new.
    pub new_roots: Vec<String>,
}

/// One changed position: an event target, or an inserted child position of a list-like target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangedPath {
    /// The declared root the position sits under.
    pub root: String,
    /// The position from the root: child indexes and map keys, outermost first.
    pub path: Vec<PathSeg>,
    /// True when the event changed the target's attribute or map keys (not its children or text).
    pub keys_changed: bool,
}

/// One step of a [`ChangedPath`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathSeg {
    Index(u32),
    Key(String),
}

/// Checks and bounds one asset kind's documents in a live room. Extraction for compaction is the
/// supertrait's job.
pub trait CrdtAssetHandler: CompactionExtractor {
    /// The size limits. The store must accept updates up to `max_update_bytes`, checked at boot.
    fn limits(&self) -> HandlerLimits;

    /// The declared roots and the shape each is read as. A recorder observes only these.
    fn roots(&self) -> &'static [(&'static str, RootKind)];

    /// The state a room keeps between applies, built once from the document the room loaded.
    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send>;

    /// Validates one change that has just been applied to `doc`. `state` is the value `room_state`
    /// built, brought up to date with this change. Returns the blob ids the changed content
    /// references. A reference that is not a UUID is `Structural`.
    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation>;

    /// Whether every id is a blob of `org_id`, in any status.
    fn check_blobs<'a>(
        &'a self,
        org_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>>;
}

/// Records what an apply changes. `start` observes the declared roots and notes which roots exist.
/// `apply` applies one update in one transaction, commits it, and reads the changed branches while
/// the transaction is still open: yrs fills that list only at commit. `finish` returns the changes
/// and releases the observers.
pub struct ChangeRecorder {
    _state: (),
}

impl ChangeRecorder {
    /// Creates each declared root with its kind, observes it, and notes the roots that exist.
    pub fn start(doc: &Doc, roots: &[(&'static str, RootKind)]) -> Self {
        todo!()
    }

    /// Applies `update` in one transaction and commits it. `Pending` when the update leaves blocks
    /// or deletes waiting on predecessors that are not in the document.
    pub fn apply(&mut self, doc: &Doc, update: Update) -> Result<(), ApplyError> {
        todo!()
    }

    /// The changes of the applied update.
    pub fn finish(self) -> Changes {
        todo!()
    }
}
