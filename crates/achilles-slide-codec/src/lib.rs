//! Pure slide rules, shared by the server and (compiled to WebAssembly) the web: the limits, the
//! ids and positions, one rule per value of a Slides document, and the table of which key stands
//! where (docs/slides.md). No yrs, no database, no clock and no randomness of its own.

mod assemble;
pub mod color;
mod data;
pub mod deck;
pub mod defaults;
pub mod frame;
mod grid;
pub mod ids;
mod inherit;
pub mod keys;
pub mod levels;
pub mod limits;
pub mod numbering;
pub mod paint;
mod parse;
pub mod positions;
pub mod props;
pub mod raw;
mod search;
pub mod shapes;
pub mod text;
pub mod theme;
mod value;

pub use value::{Plain, RuleError, Shape, Value, flag};
