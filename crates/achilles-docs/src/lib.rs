//! Docs handler for the document sync socket (W4-3 PR A). `convert` bridges a yrs root fragment to
//! the neutral `YNode` tree that achilles-doc-codec validates. `DocsHandler` implements
//! `achilles_crdt::CrdtAssetHandler` for `AssetKind::Doc`. No HTTP or socket code lives here: the
//! room and the routes come in later PRs. The Yjs rules are the `yjs` section of the codec's schema.

pub mod convert;
mod handler;

pub use handler::DocsHandler;
