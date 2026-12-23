//! Pure slide rules, shared by the server and (compiled to WebAssembly) the web: the limits, the
//! ids and positions, one rule per value of a Slides document, and the table of which key stands
//! where (docs/slides.md). No yrs, no database, no clock and no randomness of its own.

pub mod color;
pub mod defaults;
pub mod frame;
pub mod ids;
pub mod keys;
pub mod levels;
pub mod limits;
pub mod numbering;
pub mod paint;
pub mod positions;
pub mod props;
pub mod shapes;
pub mod text;
pub mod theme;
mod value;

pub use value::{Plain, RuleError, Shape, Value, flag};
