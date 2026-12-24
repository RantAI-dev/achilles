//! Slides handler for the document sync socket (docs/slides.md). [`SlidesHandler`] checks the
//! places and the structure of a live update and leaves the rules of the values to
//! achilles-slide-codec. No HTTP or socket code lives here.

mod counts;
mod deck;
mod grammar;
mod handler;
mod project;
mod room_state;
mod schema;
mod search_text;
mod test_support;
mod update_cost;
mod validate;
mod wire_value;

pub use deck::{deck, shown_pictures};
pub use handler::SlidesHandler;

/// The first content of every deck: one committed update of client id 1 (docs/slides.md).
pub const SEED: &[u8] = include_bytes!("../tests/fixtures/slide-seed.v1.bin");
#[cfg(any(test, feature = "test-support"))]
pub use test_support::{
    counts, is_poisoned, lengthen_lists, rendered, reset_steps, steps, stored_deck, stored_parts,
    structure,
};
