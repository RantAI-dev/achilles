//! Docs handler for the document sync socket (W4-3). `convert` bridges a yrs root fragment to
//! the neutral `YNode` tree that achilles-doc-codec validates. `DocsHandler` implements
//! `achilles_crdt::CrdtAssetHandler` for `AssetKind::Doc`. No HTTP or socket code lives here: the
//! room and the routes come in later PRs. The Yjs rules are the `yjs` section of the codec's schema.

mod blobs;
pub mod comments;
pub mod convert;
pub mod export;
mod extract;
pub(crate) mod grammar;
mod handler;
mod room_state;
#[cfg(test)]
mod tests;
mod update_cost;
mod validate;

#[cfg(any(test, feature = "test-support"))]
pub use grammar::{codec_runs, reset_codec_runs};
pub use handler::DocsHandler;

/// The one root every Docs update writes to (`rootFragment` in the codec's schema).
pub(crate) const ROOT: &str = "default";
