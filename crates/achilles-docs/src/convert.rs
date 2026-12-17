//! The yrs to `YNode` bridge (W4-3 PR A, plan item 3). A Docs root fragment becomes the neutral tree
//! that achilles-doc-codec validates. A shape the Yjs rules do not describe is an error, never a
//! skipped child, so a bad child next to a good one still fails.
#![allow(
    clippy::todo,
    unused_variables,
    reason = "contract stubs: each todo!() body is replaced by the build"
)]

use achilles_doc_codec::YNode;
use yrs::{ID, ReadTxn, XmlFragmentRef};

/// The nesting limit of the conversion (plan item 3). Anything deeper is `TooDeep`.
pub const MAX_DEPTH: usize = 64;

/// Why a fragment cannot be converted. Carries no document content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ConvertError {
    /// A child, a text insert or an attribute is not plain Yjs XML: a map, an `Any` child, a
    /// subdocument, a shared type inside text, or an attribute value that is not a plain `Any`.
    #[error("node is not plain Yjs XML")]
    Unsupported,
    /// Nesting is deeper than `MAX_DEPTH`.
    #[error("nesting is too deep")]
    TooDeep,
}

/// One top-level block: the yrs item id that keys its node count in the room, and its node.
#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub id: ID,
    pub node: YNode,
}

/// The yrs item id of every child of `fragment`, in order, whatever its kind. Walks by index,
/// because yrs's children iterator stops at the first child that is not an XML node.
pub fn block_ids(fragment: &XmlFragmentRef, txn: &impl ReadTxn) -> Vec<ID> {
    todo!()
}

/// The top-level block at `index`, converted. `Ok(None)` when `index` is past the last child. An
/// unsupported child is an error even when its siblings are valid.
pub fn block_at(
    fragment: &XmlFragmentRef,
    index: u32,
    txn: &impl ReadTxn,
) -> Result<Option<Block>, ConvertError> {
    todo!()
}

/// Every top-level child of `fragment`, converted in order. Used for whole documents (extraction and
/// the fixture tests); a change converts only its own blocks through `block_at`.
pub fn fragment_to_ynodes(
    fragment: &XmlFragmentRef,
    txn: &impl ReadTxn,
) -> Result<Vec<YNode>, ConvertError> {
    todo!()
}
