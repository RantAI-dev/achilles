//! The formula engine for the web: the `CalcEngine` of its `calc/types.ts`, JSON text in and out.
//!
//! An error crosses as a fixed code and nothing else, so no text of a cell reaches it.

use std::collections::BTreeMap;

use achilles_sheet_calc::{CellValue, evaluate_here};
use achilles_sheet_codec::Axis;
use achilles_sheet_codec::raw::{RawCell, RawSheet};
use achilles_sheet_input::{Book, Cell, Sheet};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

const INVALID: &str = "invalid_request";
const INTERNAL: &str = "internal";

/// A `CalcChange`.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Change {
    Cells {
        sheet: String,
        set: Vec<(String, Option<Cell>)>,
    },
    CellStyles {
        sheet: String,
        set: Vec<(String, Option<String>)>,
    },
    Sheet {
        sheet: String,
        value: Sheet,
    },
    Book {
        value: Book,
    },
}

/// One sheet with its cells by key, so that a change costs what it changes.
#[derive(Default)]
struct Held {
    structure: RawSheet,
    cells: BTreeMap<String, RawCell>,
    cell_styles: BTreeMap<String, String>,
}

#[derive(Default)]
struct Document {
    /// The book as the codec takes it, without its sheets.
    book: achilles_sheet_codec::raw::RawWorkbook,
    sheets: BTreeMap<String, Held>,
}

/// The values of one sheet, by `rowId:colId`.
type Values = (String, Vec<(String, CellValue)>);

impl Document {
    fn load(book: &str, sheets: &str) -> Result<Self, &'static str> {
        let book: Book = serde_json::from_str(book).map_err(|_| INVALID)?;
        let sheets: Vec<(String, Sheet)> = serde_json::from_str(sheets).map_err(|_| INVALID)?;
        let mut document = Self {
            book: book.raw(BTreeMap::new()),
            sheets: BTreeMap::new(),
        };
        for (id, mut sheet) in sheets {
            let cells = std::mem::take(&mut sheet.cells);
            let styles = std::mem::take(&mut sheet.cell_styles);
            let held = Held {
                structure: sheet.structure(),
                cells: cells
                    .into_iter()
                    .filter_map(|(key, cell)| Some((key, cell.raw()?)))
                    .collect(),
                cell_styles: styles.into_iter().collect(),
            };
            document.sheets.insert(id, held);
        }
        Ok(document)
    }

    fn apply(&mut self, changes: &str) -> Result<(), &'static str> {
        let changes: Vec<Change> = serde_json::from_str(changes).map_err(|_| INVALID)?;
        for change in changes {
            match change {
                Change::Cells { sheet, set } => {
                    let Some(held) = self.sheets.get_mut(&sheet) else {
                        continue;
                    };
                    for (key, cell) in set {
                        match cell.and_then(Cell::raw) {
                            Some(cell) => held.cells.insert(key, cell),
                            None => held.cells.remove(&key),
                        };
                    }
                }
                Change::CellStyles { sheet, set } => {
                    let Some(held) = self.sheets.get_mut(&sheet) else {
                        continue;
                    };
                    for (key, style) in set {
                        match style {
                            Some(style) => held.cell_styles.insert(key, style),
                            None => held.cell_styles.remove(&key),
                        };
                    }
                }
                Change::Sheet { sheet, value } => {
                    self.sheets.entry(sheet).or_default().structure = value.structure();
                }
                Change::Book { value } => self.book = value.raw(BTreeMap::new()),
            }
        }
        Ok(())
    }

    fn calculate(&self, careful: bool) -> Result<String, &'static str> {
        let mut raw = self.book.clone();
        raw.sheets = self
            .sheets
            .iter()
            .map(|(id, held)| {
                let mut sheet = held.structure.clone();
                sheet.cells = held.cells.clone().into_iter().collect();
                sheet.cell_styles = held.cell_styles.clone().into_iter().collect();
                (id.clone(), sheet)
            })
            .collect();
        let workbook = raw.assemble();
        let values = evaluate_here(&workbook, careful).map_err(|_| INTERNAL)?;
        let live = |axis: &[Axis]| -> Vec<String> {
            let ids = axis.iter().filter(|one| one.live);
            ids.map(|one| one.id.clone()).collect()
        };
        let values: Vec<Values> = values
            .sheets
            .into_iter()
            .zip(&workbook.sheets)
            .map(|(values, sheet)| {
                let (rows, cols) = (live(&sheet.rows), live(&sheet.cols));
                let at = |ids: &[String], number: u32| {
                    let index = usize::try_from(number).ok()?.checked_sub(1)?;
                    ids.get(index).cloned()
                };
                // A spill can reach past the last row or column, where no id is.
                let cells = values.cells.into_iter().filter_map(|(pos, value)| {
                    let key = format!("{}:{}", at(&rows, pos.row)?, at(&cols, pos.col)?);
                    Some((key, value))
                });
                (values.id, cells.collect())
            })
            .collect();
        serde_json::to_string(&values).map_err(|_| INTERNAL)
    }
}

/// One document and its engine.
#[wasm_bindgen]
#[derive(Default)]
pub struct SheetCalc(Document);

#[wasm_bindgen]
impl SheetCalc {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes a `CalcBook` and `[sheetId, CalcSheet][]` in place of what it held.
    pub fn load(&mut self, book: &str, sheets: &str) -> Result<(), JsError> {
        self.0 = Document::load(book, sheets).map_err(JsError::new)?;
        Ok(())
    }

    /// Applies a `CalcChange[]`: all of it, or none when it is not one. A cell whose value breaks
    /// the rules is not refused. It reads as absent, as in `load`, so what the cell held is gone.
    pub fn apply(&mut self, changes: &str) -> Result<(), JsError> {
        self.0.apply(changes).map_err(JsError::new)
    }

    /// The values as `[sheetId, [rowId:colId, CalcValue][]][]`. `careful` leaves out the functions
    /// known to stop the engine.
    pub fn calculate(&self, careful: bool) -> Result<String, JsError> {
        self.0.calculate(careful).map_err(JsError::new)
    }
}
