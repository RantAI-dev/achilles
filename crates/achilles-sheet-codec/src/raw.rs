//! A workbook as it is stored, in plain lists and maps: what a reader of a document hands over,
//! values already checked by their rules, before the reading rules R1 to R9.

use std::collections::BTreeMap;

use crate::filter::StoredFilter;
use crate::{Props, SheetState, Style};

/// The content of one stored cell.
#[derive(Debug, Clone, PartialEq)]
pub enum RawCell {
    Number(f64),
    Bool(bool),
    /// The string as stored: a formula when it starts with `=`, else literal text, with the
    /// leading `'` if it has one.
    Text(String),
    /// An array formula. `to` is the stored `row:col` key.
    Array {
        formula: String,
        to: String,
    },
}

/// One stored sheet. A list holds its batches joined, repeats included; an entry list keeps its
/// entries in list order.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawSheet {
    pub name: Option<String>,
    pub state: SheetState,
    pub color: Option<String>,
    pub frozen_rows: u32,
    pub frozen_cols: u32,
    pub rows: Vec<String>,
    pub cols: Vec<String>,
    pub deleted_rows: Vec<String>,
    pub deleted_cols: Vec<String>,
    /// By row id.
    pub row_props: Vec<(String, Props)>,
    pub col_props: Vec<(String, Props)>,
    /// By `row:col` key.
    pub cells: Vec<(String, RawCell)>,
    /// `row:col` key and style id.
    pub cell_styles: Vec<(String, String)>,
    /// The `row:col` key of the first corner to that of the last.
    pub merges: BTreeMap<String, String>,
    pub filter: Option<StoredFilter>,
}

/// The stored roots.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawWorkbook {
    pub order: Vec<String>,
    /// By sheet id.
    pub sheets: BTreeMap<String, RawSheet>,
    pub styles: BTreeMap<String, Style>,
    /// `name` or `sheetId/name` to its formula.
    pub names: BTreeMap<String, String>,
    pub locale: Option<String>,
    pub time_zone: Option<String>,
}
