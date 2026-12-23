//! The searchable text of a sheet document: per sheet in tab order its name, then the literal texts
//! and numbers of the grid. Formulas and booleans are left out.

use achilles_crdt::{ExtractError, ExtractedContent};
use achilles_sheet_codec::limits::MAX_SEARCH_TEXT_BYTES;
use achilles_sheet_codec::{CellContent, Sheet};
use yrs::Doc;

use crate::project::project;

pub(crate) fn extract(doc: &Doc) -> Result<ExtractedContent, ExtractError> {
    let workbook = project(doc).map_err(|error| ExtractError(error.to_string()))?;
    let mut text = String::new();
    for sheet in &workbook.sheets {
        if text.len() >= MAX_SEARCH_TEXT_BYTES {
            break;
        }
        append(&mut text, sheet);
    }
    let mut end = text.len().min(MAX_SEARCH_TEXT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    Ok(ExtractedContent {
        text,
        ..ExtractedContent::default()
    })
}

/// A tab between cells of a row and a newline between rows. It stops once the cut is reached, so a
/// huge sheet builds no huge string.
fn append(text: &mut String, sheet: &Sheet) {
    if !text.is_empty() {
        text.push('\n');
    }
    text.push_str(&sheet.name);
    // Rows count from 1.
    let mut row = 0;
    for (at, content) in &sheet.cells {
        if text.len() >= MAX_SEARCH_TEXT_BYTES {
            break;
        }
        let number;
        let value = match content {
            CellContent::Text(value) => value,
            CellContent::Number(value) => {
                number = value.to_string();
                &number
            }
            CellContent::Bool(_) | CellContent::Formula { .. } | CellContent::Array { .. } => {
                continue;
            }
        };
        text.push(if at.row == row { '\t' } else { '\n' });
        row = at.row;
        text.push_str(value);
    }
}
