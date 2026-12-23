//! What a workbook calculates to.

use std::collections::BTreeMap;

use achilles_sheet_codec::Pos;
use serde::Serialize;

/// The values of a workbook, the sheets in tab order, hidden ones included. The JSON is:
///
/// ```json
/// { "sheets": [ { "id": "s1", "cells": {
///     "1:1": { "value": 1234.5, "text": "1,234.50" },
///     "2:1": { "value": true, "text": "TRUE" },
///     "3:1": { "value": "00123", "text": "00123" },
///     "4:1": { "value": { "error": "#DIV/0!" }, "text": "#DIV/0!" } } } ] }
/// ```
///
/// A key of `cells` is a live 1-based `row:col`. A cell is listed when it has content or an array
/// or spill puts a value there, not when it only has a style. `value` is a JSON number, boolean or
/// string, or an object for an error, and `text` is the value in the cell's number format: its own,
/// else its row's, else its column's.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Values {
    pub sheets: Vec<SheetValues>,
}

/// The values of one sheet.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SheetValues {
    pub id: String,
    pub cells: BTreeMap<Pos, CellValue>,
}

/// One calculated cell.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CellValue {
    pub value: Value,
    pub text: String,
}

/// The typed value of a cell.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Value {
    Number(f64),
    Bool(bool),
    Text(String),
    /// The error as Excel spells it, `#REF!` for one.
    Error {
        error: String,
    },
}
