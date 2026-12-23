//! What a reader builds a new workbook with: ids, keys, text as stored and the limits a document
//! has.

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::{
    MAX_AXIS_IDS, MAX_CELLS, MAX_DOCUMENT_BYTES, MAX_SHEET_COLS, MAX_SHEET_ROWS, MAX_TEXT_UTF16,
};
use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};

/// The size of the seed, and the least a new sheet has.
const MIN_ROWS: u32 = 1_000;
const MIN_COLS: u32 = 26;

/// The totals the limits of a document are about, counted while it is built, so a file that says
/// one thing many times stops early.
#[derive(Debug, Default)]
pub(crate) struct Budget {
    bytes: usize,
    cells: usize,
    axis_ids: usize,
}

impl Budget {
    /// Counts text the document will hold.
    pub(crate) fn text(&mut self, length: usize) -> Result<(), OfficeError> {
        self.bytes = self.bytes.saturating_add(length);
        within(self.bytes, MAX_DOCUMENT_BYTES)
    }

    pub(crate) fn cell(&mut self, cell: &RawCell) -> Result<(), OfficeError> {
        self.cells += 1;
        within(self.cells, MAX_CELLS)?;
        match cell {
            RawCell::Text(text) => self.text(text.len()),
            RawCell::Array { formula, .. } => self.text(formula.len()),
            RawCell::Number(_) | RawCell::Bool(_) => Ok(()),
        }
    }
}

pub(crate) fn within(count: usize, limit: usize) -> Result<(), OfficeError> {
    if count > limit {
        return Err(OfficeError::PayloadTooLarge);
    }
    Ok(())
}

/// A sheet whose axes end at its last content, at `rows` and `cols`, and are no smaller than the
/// seed's.
pub(crate) fn sheet_of(rows: u32, cols: u32, budget: &mut Budget) -> Result<RawSheet, OfficeError> {
    within(rows as usize, MAX_SHEET_ROWS)?;
    within(cols as usize, MAX_SHEET_COLS)?;
    let rows = rows.max(MIN_ROWS);
    let cols = cols.max(MIN_COLS);
    budget.axis_ids += rows as usize + cols as usize;
    within(budget.axis_ids, MAX_AXIS_IDS)?;
    Ok(RawSheet {
        rows: (1..=rows).map(row_id).collect(),
        cols: (1..=cols).map(col_id).collect(),
        ..RawSheet::default()
    })
}

/// Puts `sheet` at the end of the tabs and returns its id.
pub(crate) fn push_sheet(workbook: &mut RawWorkbook, sheet: RawSheet) -> String {
    let id = format!("s{}", workbook.order.len() + 1);
    workbook.order.push(id.clone());
    workbook.sheets.insert(id.clone(), sheet);
    id
}

pub(crate) fn row_id(number: u32) -> String {
    format!("r{}", base36(number))
}

pub(crate) fn col_id(number: u32) -> String {
    format!("c{}", base36(number))
}

/// The `row:col` key of a cell, by its 1-based position.
pub(crate) fn key(row: u32, col: u32) -> String {
    format!("{}:{}", row_id(row), col_id(col))
}

/// Short, so an id stays within five characters up to the largest axis.
pub(crate) fn base36(mut number: u32) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(number % 36, 36).unwrap_or('0'));
        number /= 36;
        if number == 0 {
            break;
        }
    }
    digits.iter().rev().collect()
}

/// Literal text as stored: one that starts like a formula or like an escaped text gets `'`.
///
/// # Errors
///
/// [`OfficeError::PayloadTooLarge`] for a text above what a cell holds.
pub(crate) fn literal(text: &str) -> Result<RawCell, OfficeError> {
    within(text.encode_utf16().count(), MAX_TEXT_UTF16)?;
    Ok(RawCell::Text(if text.starts_with(['=', '\'']) {
        format!("'{text}")
    } else {
        text.to_owned()
    }))
}
