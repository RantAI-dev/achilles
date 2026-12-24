//! Pure sheet rules, shared by the server and (compiled to WebAssembly) the web: the limits, the
//! value rules of the schema, the neutral [`Workbook`] that a document reads as, its assembly from
//! stored parts, the reference tokens of a stored formula, and the resolution of a token against an
//! axis, and the filter of a sheet. No yrs and no database.

mod assemble;
mod axis;
mod boxes;
mod covers;
pub mod filter;
pub mod formula;
pub mod ids;
pub mod limits;
pub mod raw;
mod resolve;
pub mod rules;
mod style_rules;
mod workbook;

pub use resolve::Resolver;
pub use style_rules::Scalar;
pub use workbook::{
    Area, Axis, Border, CellContent, Edge, Name, Pos, Props, Resolved, Sheet, SheetState, Style,
    Workbook,
};
