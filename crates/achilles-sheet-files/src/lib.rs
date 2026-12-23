//! Office files of a Sheet. Their input is hostile: the work can use all memory, run for hours or
//! abort. So only the office child runs these, never the server's own process
//! (`achilles_office::OfficeWorker`).

mod document;
mod export_csv;

pub use export_csv::{EXPORT_CSV, EXPORT_CSV_LIMITS, export_csv};
