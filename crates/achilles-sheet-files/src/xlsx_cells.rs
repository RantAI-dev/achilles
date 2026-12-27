//! What the importer read, as a new workbook. Formulas are stored the way a client would store
//! the text a person typed.

use std::collections::HashSet;

use achilles_office::OfficeError;
use achilles_sheet_calc::{Stabilizer, readable_formula};
use achilles_sheet_codec::limits::{
    MAX_CELL_STYLES, MAX_DOCUMENT_BYTES, MAX_FROZEN, MAX_PROPS, MAX_SHEET_COLS,
    MAX_SHEET_NAME_UTF16,
};
use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Props, SheetState, Workbook as Structure, rules};
use ironcalc::base::expressions::token::Error;
use ironcalc::base::expressions::types::CellReferenceRC;
use ironcalc::base::expressions::utils::is_valid_identifier;
use ironcalc::base::types::{
    ArrayKind, Cell, FormulaValue, SheetState as XlsxState, SpillValue, Workbook, Worksheet,
};

use crate::left_out::LeftOut;
use crate::new_sheet::{Budget, col_id, key, literal, push_sheet, row_id, sheet_of, within};
use crate::xlsx_dates::DAYS_1904;
use crate::xlsx_formula::{Converter, Use, Written};
use crate::xlsx_kept::{Formula, Place, SheetKept};
use crate::xlsx_lookups::Lookups;
use crate::xlsx_package::Prepared;
use crate::xlsx_parts::Name;
use crate::xlsx_style::Styles;

pub(crate) fn workbook(
    book: &Workbook,
    prepared: Prepared,
    dropped: &mut LeftOut,
) -> Result<RawWorkbook, OfficeError> {
    let mut budget = Budget::default();
    let mut sheets = Vec::with_capacity(book.worksheets.len());
    let none_kept = SheetKept::default();
    let kept = |index: usize| prepared.kept.get(index).unwrap_or(&none_kept);
    for (index, sheet) in book.worksheets.iter().enumerate() {
        let (rows, cols) = extent(sheet, &kept(index).merges)?;
        sheets.push(sheet_of(rows, cols, &mut budget)?);
    }
    let structure = structure(book, &sheets);
    let sheet_names: Vec<String> = book.worksheets.iter().map(|s| s.name.clone()).collect();
    let defined = prepared.names.iter().map(|one| one.name.to_lowercase());
    let mut reader = Reader {
        stabilizer: Stabilizer::new(&structure),
        converter: Converter::new(sheet_names, &book.tables, defined.collect()),
        styles: Styles::new(book),
        date1904: prepared.date1904,
        book,
        budget,
        dropped,
        lookups: prepared.lookups,
        formula_bytes: prepared.formula_bytes,
        props: 0,
        cell_styles: 0,
    };

    let mut workbook = RawWorkbook::default();
    let mut taken = Names::default();
    // A workbook with no sheet to show cannot be worked in: its visible tab was not a sheet.
    let none_shown = book
        .worksheets
        .iter()
        .all(|s| s.state != XlsxState::Visible);
    // Before any cell, which is judged by what it gets of each name.
    let names = reader.convert_names(&prepared.names, &prepared.hidden);
    for (index, (source, mut sheet)) in book.worksheets.iter().zip(sheets).enumerate() {
        let styled = reader.layout(source, &kept(index).merges, &mut sheet)?;
        reader.cells(index, source, kept(index), &styled, &mut sheet)?;
        if none_shown && index == 0 {
            sheet.state = SheetState::Visible;
        }
        sheet.name = Some(taken.claim(&source.name));
        push_sheet(&mut workbook, sheet);
    }
    reader.insert_names(&prepared.names, names, &mut workbook)?;
    workbook.styles = reader.styles.table;
    Ok(workbook)
}

/// The rows and the columns that have a style.
#[derive(Default)]
struct Styled {
    rows: HashSet<u32>,
    cols: HashSet<u32>,
}

/// The last row and column that hold content or belong to a merge.
fn extent(sheet: &Worksheet, merges: &[(Place, Place)]) -> Result<(u32, u32), OfficeError> {
    let (mut rows, mut cols) = (0, 0);
    for (row, col, cell) in sheet.sheet_data.cells() {
        let empty = matches!(cell.as_ref(), Cell::EmptyCell { .. });
        if !empty {
            rows = rows.max(row);
            cols = cols.max(col);
        }
    }
    let count = |n: i32| u32::try_from(n).map_err(|_| OfficeError::Invalid);
    let (mut rows, mut cols) = (count(rows)?, count(cols)?);
    for (_, last) in merges {
        rows = rows.max(last.0);
        cols = cols.max(last.1);
    }
    Ok((rows, cols))
}

/// The sheets as the formulas name them, with their axes: what a reference becomes ids by.
fn structure(book: &Workbook, sheets: &[RawSheet]) -> Structure {
    let mut raw = RawWorkbook::default();
    for (source, sheet) in book.worksheets.iter().zip(sheets) {
        let named = RawSheet {
            name: Some(source.name.clone()),
            rows: sheet.rows.clone(),
            cols: sheet.cols.clone(),
            ..RawSheet::default()
        };
        push_sheet(&mut raw, named);
    }
    raw.assemble()
}

struct Reader<'a, 's> {
    stabilizer: Stabilizer<'s>,
    converter: Converter<'a>,
    styles: Styles<'a>,
    date1904: bool,
    book: &'a Workbook,
    budget: Budget,
    dropped: &'a mut LeftOut,
    lookups: Lookups,
    /// The bytes of formula text read so far.
    formula_bytes: usize,
    props: usize,
    cell_styles: usize,
}

impl Reader<'_, '_> {
    fn cells(
        &mut self,
        index: usize,
        source: &Worksheet,
        kept: &SheetKept,
        styled: &Styled,
        sheet: &mut RawSheet,
    ) -> Result<(), OfficeError> {
        let (rows, cols) = (sheet.rows.len(), sheet.cols.len());
        // The cells whose formula fills others, and those filled, by the cell that fills them.
        let mut arrays = HashSet::new();
        let mut filled = Vec::new();
        for (row, col, cell) in source.sheet_data.cells() {
            let (Ok(row), Ok(col)) = (u32::try_from(row), u32::try_from(col)) else {
                return Err(OfficeError::Invalid);
            };
            if row == 0 || col == 0 || row as usize > rows || col as usize > cols {
                continue;
            }
            let format = cell.get_style();
            let mut id = self.styles.id(format, self.dropped)?;
            // A plain cell of the file stays plain in a row or column that has a style.
            if id.is_none() && (styled.rows.contains(&row) || styled.cols.contains(&col)) {
                id = Some(self.styles.plain_id()?);
            }
            if let Some(id) = id {
                self.cell_styles += 1;
                within(self.cell_styles, MAX_CELL_STYLES)?;
                sheet.cell_styles.push((key(row, col), id));
            }
            let at = CellReferenceRC {
                sheet: source.name.clone(),
                row: i32::try_from(row).map_err(|_| OfficeError::Invalid)?,
                column: i32::try_from(col).map_err(|_| OfficeError::Invalid)?,
            };
            if let Cell::SpillCell { a, v, s } = cell.as_ref() {
                filled.push(((row, col), *a, v.clone(), *s));
                continue;
            }
            let formula = self.formula(index, source, kept, (row, col), &at, cell.as_ref())?;
            if formula.is_some() && matches!(cell.as_ref(), Cell::ArrayFormula { .. }) {
                arrays.insert((at.row, at.column));
            }
            let string = kept.strings.get(&(row, col));
            let content = match string.filter(|_| formula.is_none()) {
                Some(string) => {
                    let text = self.book.shared_strings.get(*string);
                    text_cell(text.ok_or(OfficeError::Invalid)?)?
                }
                None => self.content(&at, formula, cell.as_ref())?,
            };
            if let Some(content) = content {
                self.budget.cell(&content)?;
                sheet.cells.push((key(row, col), content));
            }
        }
        // What a formula fills is calculated again. Without the formula, the values stay.
        for ((row, col), anchor, value, format) in filled {
            if arrays.contains(&anchor) {
                continue;
            }
            let content = match value {
                SpillValue::Boolean(flag) => Some(RawCell::Bool(flag)),
                SpillValue::Number(number) => Some(self.number(number, format)?),
                SpillValue::Text(text) => text_cell(&text)?,
                SpillValue::Error(error) => Some(error_formula(&error)),
            };
            if let Some(content) = content {
                self.budget.cell(&content)?;
                sheet.cells.push((key(row, col), content));
            }
        }
        Ok(())
    }

    /// What the cell `at` holds: `formula`, the stored form of its own, or else its value.
    fn content(
        &mut self,
        at: &CellReferenceRC,
        formula: Option<String>,
        cell: &Cell,
    ) -> Result<Option<RawCell>, OfficeError> {
        Ok(match cell {
            Cell::EmptyCell { .. } | Cell::SpillCell { .. } => None,
            Cell::BooleanCell { v, .. } => Some(RawCell::Bool(*v)),
            Cell::NumberCell { v, s } => Some(self.number(*v, *s)?),
            Cell::ErrorCell { ei, .. } => Some(error_formula(ei)),
            Cell::SharedString { si, .. } => {
                let text = usize::try_from(*si)
                    .ok()
                    .and_then(|si| self.book.shared_strings.get(si))
                    .ok_or(OfficeError::Invalid)?;
                text_cell(text)?
            }
            Cell::CellFormula { s, v, .. } => match formula {
                Some(formula) => Some(RawCell::Text(formula)),
                None => self.cached(v, *s)?,
            },
            Cell::ArrayFormula { s, r, kind, v, .. } => match formula {
                Some(formula) if *kind == ArrayKind::Cse => {
                    let row = u32::try_from(at.row.saturating_add(r.1 - 1));
                    let col = u32::try_from(at.column.saturating_add(r.0 - 1));
                    let (Ok(row), Ok(col)) = (row, col) else {
                        return Err(OfficeError::Invalid);
                    };
                    let to = key(row, col);
                    Some(RawCell::Array { formula, to })
                }
                Some(formula) => Some(RawCell::Text(formula)),
                None => self.cached(v, *s)?,
            },
        })
    }

    /// A number with a date format moves to the calendar that starts in 1899.
    fn number(&mut self, value: f64, format: i32) -> Result<RawCell, OfficeError> {
        let dated = self.date1904 && self.styles.is_dated(format);
        let value = if dated { value + DAYS_1904 } else { value };
        if rules::number(value).is_err() {
            return literal(&value.to_string());
        }
        Ok(RawCell::Number(value))
    }

    /// The stored form of the formula of the cell at `place`, `None` for a cell without one and
    /// for one a document does not hold, which is counted.
    fn formula(
        &mut self,
        index: usize,
        source: &Worksheet,
        kept: &SheetKept,
        place: Place,
        at: &CellReferenceRC,
        cell: &Cell,
    ) -> Result<Option<String>, OfficeError> {
        let Some(formula) = kept.formulas.get(&place) else {
            return Ok(None);
        };
        let stored = match cell {
            Cell::CellFormula { f, .. } | Cell::ArrayFormula { f, .. } => {
                let imported = usize::try_from(*f)
                    .ok()
                    .and_then(|f| source.shared_formulas.get(f));
                match imported {
                    Some(imported) => {
                        let array = matches!(cell, Cell::ArrayFormula { .. });
                        self.stored(index, kept, formula, place, (at, array), imported)?
                    }
                    None => None,
                }
            }
            _ => None,
        };
        if stored.is_none() {
            self.dropped.add("formulas", 1);
        }
        Ok(stored)
    }

    fn stored(
        &mut self,
        index: usize,
        kept: &SheetKept,
        formula: &Formula,
        place: Place,
        (at, array): (&CellReferenceRC, bool),
        imported: &str,
    ) -> Result<Option<String>, OfficeError> {
        let (first, text, shared) = match formula {
            Formula::Own(text) => (place, text, None),
            Formula::Shared(number) => {
                let Some((first, text)) = kept.shared.get(number) else {
                    return Ok(None);
                };
                // The text counts for each cell that shares it.
                if *first != place {
                    self.formula_bytes += text.len();
                    within(self.formula_bytes, MAX_DOCUMENT_BYTES)?;
                }
                (*first, text, Some(*number))
            }
        };
        if !self.lookups.reader(text) {
            return Ok(None);
        }
        let anchor = CellReferenceRC {
            sheet: at.sheet.clone(),
            row: i32::try_from(first.0).map_err(|_| OfficeError::Invalid)?,
            column: i32::try_from(first.1).map_err(|_| OfficeError::Invalid)?,
        };
        let written = Written {
            text,
            anchor: &anchor,
            sheet: index,
            shared,
            array,
        };
        let stabilizer = &self.stabilizer;
        let store = |typed: &str| store(stabilizer, typed, index);
        Ok(self.converter.cell(&written, at, imported, store))
    }

    /// The value the file holds for a formula.
    fn cached(
        &mut self,
        value: &FormulaValue,
        format: i32,
    ) -> Result<Option<RawCell>, OfficeError> {
        Ok(match value {
            FormulaValue::Unevaluated => None,
            FormulaValue::Boolean(flag) => Some(RawCell::Bool(*flag)),
            FormulaValue::Number(number) => Some(self.number(*number, format)?),
            FormulaValue::Text(text) => text_cell(text)?,
            FormulaValue::Error { ei, .. } => Some(error_formula(ei)),
        })
    }

    /// Sizes, merges, frozen panes, the tab. Answers which rows and columns have a style.
    fn layout(
        &mut self,
        source: &Worksheet,
        merges: &[(Place, Place)],
        sheet: &mut RawSheet,
    ) -> Result<Styled, OfficeError> {
        let (rows, cols) = (sheet.rows.len(), sheet.cols.len());
        let mut styled = Styled::default();
        for row in &source.rows {
            let Ok(number) = u32::try_from(row.r) else {
                continue;
            };
            if number == 0 || number as usize > rows {
                continue;
            }
            let mut props = Props {
                hidden: row.hidden,
                // Points to pixels.
                size: row
                    .custom_height
                    .then(|| (row.height * 4.0 / 3.0).round())
                    .and_then(|px| rules::size_px(px).ok()),
                style: None,
            };
            if row.custom_format {
                props.style = self.styles.id(row.s, self.dropped)?;
                if props.style.is_some() {
                    styled.rows.insert(number);
                }
            }
            if props != Props::default() {
                self.props += 1;
                within(self.props, MAX_PROPS)?;
                sheet.row_props.push((row_id(number), props));
            }
        }
        // Ranges that overlap are no valid sheet, and each is walked over.
        let mut walked = 0;
        for range in &source.cols {
            let first = usize::try_from(range.min.max(1)).unwrap_or(usize::MAX);
            let last = usize::try_from(range.max).unwrap_or(0).min(cols);
            let mut props = Props {
                hidden: range.hidden,
                // Character widths to pixels.
                size: range
                    .custom_width
                    .then(|| (range.width * 7.0).round())
                    .and_then(|px| rules::size_px(px).ok()),
                style: None,
            };
            if let Some(format) = range.style {
                props.style = self.styles.id(format, self.dropped)?;
            }
            if props == Props::default() {
                continue;
            }
            for number in first..=last {
                walked += 1;
                within(walked, 2 * MAX_SHEET_COLS)?;
                self.props += 1;
                within(self.props, MAX_PROPS)?;
                let number = u32::try_from(number).map_err(|_| OfficeError::Invalid)?;
                if props.style.is_some() {
                    styled.cols.insert(number);
                }
                sheet.col_props.push((col_id(number), props.clone()));
            }
        }
        for (first, last) in merges {
            let (first, last) = (key(first.0, first.1), key(last.0, last.1));
            sheet.merges.insert(first, last);
        }
        let frozen = |count: i32, most: usize| {
            let count = u32::try_from(count).unwrap_or(0).min(MAX_FROZEN);
            count.min(u32::try_from(most).unwrap_or(u32::MAX))
        };
        sheet.frozen_rows = frozen(source.frozen_rows, rows);
        sheet.frozen_cols = frozen(source.frozen_columns, cols);
        sheet.color = self.styles.color(&source.color);
        if source.state != XlsxState::Visible {
            sheet.state = SheetState::Hidden;
        }
        Ok(styled)
    }

    /// The stored form of each defined name, `None` for one left out, and for the cells what
    /// each gives them. `hidden` are the names the workbook has and none of them reads.
    fn convert_names(
        &mut self,
        names: &[Name],
        hidden: &[(Option<usize>, String)],
    ) -> Vec<Option<String>> {
        for (tab, name) in hidden {
            self.converter.define(*tab, name, Use::None);
        }
        let mut converted = Vec::with_capacity(names.len());
        for name in names {
            let index = name.tab.unwrap_or(self.book.worksheets.len());
            let stabilizer = &self.stabilizer;
            let store = |typed: &str| store(stabilizer, typed, index);
            // A name past the limit on looked-up names is not parsed.
            let asked = rules::defined_name(&name.name).is_ok() && self.lookups.reader(&name.text);
            let found = asked
                .then(|| self.converter.name(&name.text, name.tab.is_some(), store))
                .flatten();
            let gives = found.as_ref().filter(|_| is_valid_identifier(&name.name));
            let gives = gives.map_or(Use::None, |(_, gives)| *gives);
            self.converter.define(name.tab, &name.name, gives);
            converted.push(found.map(|(stored, _)| stored));
        }
        converted
    }

    fn insert_names(
        &mut self,
        names: &[Name],
        converted: Vec<Option<String>>,
        workbook: &mut RawWorkbook,
    ) -> Result<(), OfficeError> {
        for (name, formula) in names.iter().zip(converted) {
            let scope = name.tab.and_then(|tab| workbook.order.get(tab));
            let key = scope.map_or_else(
                || name.name.clone(),
                |sheet| format!("{sheet}/{}", name.name),
            );
            match formula.filter(|_| rules::name_key(&key).is_ok()) {
                Some(formula) => {
                    self.budget.text(key.len() + formula.len())?;
                    workbook.names.insert(key, formula);
                }
                None => self.dropped.add("definedNames", 1),
            }
        }
        Ok(())
    }
}

/// The stored form of a typed formula on the sheet at `index`, `None` for one the engine would not
/// read back.
fn store(stabilizer: &Stabilizer<'_>, typed: &str, index: usize) -> Option<String> {
    let stored = readable_formula(typed).then(|| stabilizer.to_stable(typed, index).ok());
    stored.flatten()
}

/// An error a cell holds, as the formula that gives it.
fn error_formula(error: &Error) -> RawCell {
    RawCell::Text(format!("={error}"))
}

/// An empty text is no content. No cell holds NUL, which a file can spell `_x0000_`.
fn text_cell(text: &str) -> Result<Option<RawCell>, OfficeError> {
    if text.contains('\0') {
        return Err(OfficeError::Invalid);
    }
    if text.is_empty() {
        return Ok(None);
    }
    literal(text).map(Some)
}

/// Sheet names the document takes, unique the way the reading rules make them.
#[derive(Default)]
struct Names(Vec<String>);

impl Names {
    fn claim(&mut self, name: &str) -> String {
        let barred = |c: char| c.is_control() || "[]:*?/\\`".contains(c);
        let clean: String = name
            .chars()
            .map(|c| if barred(c) { ' ' } else { c })
            .collect();
        let mut base = cut(clean.trim_matches('\''), MAX_SHEET_NAME_UTF16);
        // The cut may leave a quote at the end.
        base.truncate(base.trim_end_matches('\'').len());
        if base.is_empty() {
            base = "Sheet".to_owned();
        }
        let mut claimed = base.clone();
        let mut number = 1_u32;
        while self.0.contains(&claimed.to_lowercase()) {
            number += 1;
            let suffix = format!(" ({number})");
            claimed = cut(&base, MAX_SHEET_NAME_UTF16.saturating_sub(suffix.len())) + &suffix;
        }
        self.0.push(claimed.to_lowercase());
        claimed
    }
}

/// The start of `text` within `most` UTF-16 units.
fn cut(text: &str, most: usize) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= most
        })
        .collect()
}
