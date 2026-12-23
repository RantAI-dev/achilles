//! Slides handler for the document sync socket (docs/slides.md). [`SlidesHandler`] checks the
//! places and the structure of a live update and leaves the rules of the values to
//! achilles-slide-codec. Not registered on the server yet: the counts, the cost bound, the first
//! content, the blob check and the search text are still to come. No HTTP or socket code lives here.

mod grammar;
mod handler;
mod room_state;
mod schema;
#[cfg(any(test, feature = "test-support"))]
mod test_support;
mod validate;
mod wire_value;

pub use handler::SlidesHandler;
#[cfg(any(test, feature = "test-support"))]
pub use test_support::{is_poisoned, structure};
