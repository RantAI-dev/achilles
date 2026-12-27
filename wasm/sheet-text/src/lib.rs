//! The text of formulas for the web: the stored form, the A1 form, and a typed formula that
//! follows its cells; and which cells pass the condition of a filter. No engine is linked. An error
//! crosses as a fixed code and nothing else.

use std::collections::BTreeMap;

use achilles_sheet_calc::{StableError, readable_formula, retarget, to_a1, to_stable};
use achilles_sheet_codec::Workbook;
use achilles_sheet_codec::formula::FormulaError;
use achilles_sheet_input::{Book, Sheet};
use serde::Deserialize;
use serde_json::json;
use wasm_bindgen::prelude::*;

mod filter;

const INVALID: &str = "invalid_request";

/// A `SheetStructure`.
#[derive(Deserialize)]
struct Structure {
    book: Book,
    sheets: Vec<(String, Sheet)>,
}

fn workbook(structure: &str) -> Result<Workbook, &'static str> {
    let Structure { book, sheets } = serde_json::from_str(structure).map_err(|_| INVALID)?;
    let sheets: BTreeMap<_, _> = sheets
        .into_iter()
        .map(|(id, sheet)| (id, sheet.structure()))
        .collect();
    Ok(book.raw(sheets).assemble())
}

/// The index of the sheet, past the last one for a sheet that is not there.
fn index(workbook: &Workbook, sheet: &str) -> usize {
    let found = workbook.sheets.iter().position(|one| one.id == sheet);
    found.unwrap_or(workbook.sheets.len())
}

/// The byte of `text` that `units` of UTF-16 lie before.
fn byte_at(text: &str, units: u32) -> usize {
    let mut before = 0;
    let found = text.char_indices().find(|(_, c)| {
        let here = before;
        before += c.len_utf16();
        u32::try_from(here).is_ok_and(|here| here >= units)
    });
    found.map_or(text.len(), |(at, _)| at)
}

/// The structure of one document, and the texts read against it.
#[wasm_bindgen]
#[derive(Default)]
pub struct SheetTexts(Workbook);

#[wasm_bindgen]
impl SheetTexts {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes a `SheetStructure` in place of the one held.
    #[wasm_bindgen(js_name = setStructure)]
    pub fn set_structure(&mut self, structure: &str) -> Result<(), JsError> {
        self.0 = workbook(structure).map_err(JsError::new)?;
        Ok(())
    }

    /// `[sheetId, name][]` in tab order, the names as the reading rules make them unique (R8).
    #[wasm_bindgen(js_name = shownNames)]
    #[must_use]
    pub fn shown_names(&self) -> String {
        let names = self.0.sheets.iter();
        let names: Vec<_> = names.map(|sheet| json!([sheet.id, sheet.name])).collect();
        json!(names).to_string()
    }

    /// `{"ok": stored}` of a formula typed on `sheet`, or `{"error": "syntax" | "tooLong"}`.
    #[wasm_bindgen(js_name = toStable)]
    #[must_use]
    pub fn to_stable(&self, text: &str, sheet: &str) -> String {
        match to_stable(text, &self.0, index(&self.0, sheet)) {
            Err(StableError::Formula(FormulaError::TooLong)) => json!({ "error": "tooLong" }),
            Ok(stored) if readable_formula(text) => json!({ "ok": stored }),
            _ => json!({ "error": "syntax" }),
        }
        .to_string()
    }

    /// The A1 form of a stored formula on `sheet`.
    #[wasm_bindgen(js_name = toA1)]
    #[must_use]
    pub fn to_a1(&self, stored: &str, sheet: &str) -> String {
        to_a1(stored, &self.0.resolver(), index(&self.0, sheet))
    }

    /// `1` or `0` for each of `cells`, `[text, number | null][]`: whether it passes the
    /// `FilterCondition`.
    #[wasm_bindgen(js_name = filterCells)]
    pub fn filter_cells(&self, condition: &str, cells: &str) -> Result<String, JsError> {
        filter::passing(condition, cells).ok_or_else(|| JsError::new(INVALID))
    }

    /// `{"text", "caret"}` of the typed text moved from the held structure to `next`. Both carets
    /// count UTF-16 units, as the page does.
    pub fn retarget(
        &self,
        text: &str,
        sheet: &str,
        caret: u32,
        next: &str,
    ) -> Result<String, JsError> {
        let next = workbook(next).map_err(JsError::new)?;
        let (text, caret) = retarget(text, byte_at(text, caret), sheet, &self.0, &next);
        let caret = text.get(..caret).unwrap_or(&text).encode_utf16().count();
        Ok(json!({ "text": text, "caret": caret }).to_string())
    }
}
