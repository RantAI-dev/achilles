//! Sheets handler for the document sync socket. `SheetsHandler` implements
//! `achilles_crdt::CrdtAssetHandler` for `AssetKind::Sheet`, and [`project`] reads a document as
//! the neutral workbook of achilles-sheet-codec. No HTTP or socket code lives here.

#[cfg(test)]
mod cost_fixtures;
mod counts;
mod filter_source;
mod grammar;
mod handler;
mod project;
mod room_state;
mod schema;
mod search_text;
mod test_support;
mod update_cost;
mod validate;
mod values;

pub use handler::SheetsHandler;
pub use project::{ProjectError, project};
#[cfg(any(test, feature = "test-support"))]
pub use test_support::{block_recounts, reset_block_recounts, reset_steps, steps};

/// Whether a room of this stored document takes changes: it does not when the document breaks a
/// rule of the schema.
#[must_use]
pub fn loads(doc: &yrs::Doc) -> bool {
    !room_state::build(doc).poisoned
}

/// The first content of every Sheet: one committed Yjs update made by client id 1, holding one
/// sheet of 1,000 rows and 26 columns. An empty document reads as it.
pub const SEED: &[u8] = include_bytes!("../tests/fixtures/sheet-seed.v1.bin");
