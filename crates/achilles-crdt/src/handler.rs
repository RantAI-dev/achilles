//! The per-kind handler contract. A handler checks each update of a live room before
//! the room stores and broadcasts it, and bounds the document the room builds. achilles-docs
//! implements it for Docs. The change recorder lives in `handler/recorder.rs`.

use std::any::Any;
use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;

use uuid::Uuid;
use yrs::branch::BranchID;
use yrs::{Doc, IdSet};

use crate::extract::CompactionExtractor;
use crate::wire::WireUpdate;

mod recorder;

pub use recorder::ChangeRecorder;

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
    /// Applying the update takes more work than one update may. The document is not at fault.
    TooCostly,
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

/// What one recorded apply touched, read from the transaction after it committed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Changes {
    /// The root of every changed branch, declared or not, sorted and without duplicates.
    pub changed_roots: Vec<String>,
    /// The roots present after the apply and absent before it, sorted. `start` creates the declared
    /// roots, so a declared root is never new.
    pub new_roots: Vec<String>,
    /// The nested branches the apply changed, sorted. yrs lists every ancestor of a changed
    /// branch here, up to its root, so a touched top-level block appears by its item id. yrs
    /// never lists a branch the same apply created, because `add_changed_type` checks
    /// `has_added`: one update that adds a paragraph with text inside an existing blockquote
    /// B lists B and its ancestors, not the new paragraph or its text. A handler needs
    /// both to see new content: re-validate the subtrees of the listed branches, which
    /// alone shows that paragraph inside B, and use `Resolution::added_roots()`
    /// (obtained from `resolve_update` before the apply), which alone shows a new
    /// top-level branch under a root, since `added_roots()` lists types added at a
    /// root only and such a branch is never in `changed`.
    pub changed: Vec<BranchID>,
    /// The ranges the apply deleted. These can be more than the update's delete set, such as all
    /// that a deleted type holds, so a handler re-validates the changed content.
    pub deleted: IdSet,
}

/// Checks and bounds one asset kind's documents in a live room. Extraction for compaction is the
/// supertrait's job.
///
/// A handler must bound the total depth of the document, stored part included. Place
/// resolution counts a new type's depth from its stored ancestors and refuses a total
/// past its own cap, so shallow updates cannot stack past it unchecked; but a handler
/// limit shallower than that cap must still be applied to the same total — the stored
/// ancestors count, they are not depth zero. One delete makes yrs recurse over the
/// whole chain, however it was assembled.
pub trait CrdtAssetHandler: CompactionExtractor {
    /// The size limits. The store must accept updates up to `max_update_bytes`, checked at boot.
    fn limits(&self) -> HandlerLimits;

    /// The declared roots and the shape each is read as. A recorder observes only these.
    fn roots(&self) -> &'static [(&'static str, RootKind)];

    /// The state a room keeps between applies, built once from the document the room loaded.
    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send>;

    /// Checks one decoded update against `doc` before it is applied, stages what the apply
    /// needs to commit, and returns what the apply costs, in the units of
    /// [`check_update_cost`](crate::check_update_cost). An error means nothing was applied and
    /// `state` still matches the document, so the room needs no reload. The room decodes the
    /// bytes first: an update the wire decoder refuses never reaches this call.
    fn check_update(
        &self,
        doc: &Doc,
        update: &WireUpdate,
        state: &mut (dyn Any + Send),
    ) -> Result<u64, HandlerViolation>;

    /// Validates one change that has just been applied to `doc`, and commits what
    /// `check_update` staged. Calling it without a preceding `check_update` is `Structural`.
    /// `state` is the value `room_state` built, brought up to date with this change. Returns
    /// the blob ids the changed content references. A reference that is not a UUID is
    /// `Structural`.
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

    /// Whether an update of the asset `asset_id` of `org_id` may name these blobs. The room asks
    /// this one. A kind that registers its pictures on the asset checks the registration; the
    /// others check the organization.
    fn check_asset_blobs<'a>(
        &'a self,
        org_id: Uuid,
        _asset_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        self.check_blobs(org_id, ids)
    }
}
