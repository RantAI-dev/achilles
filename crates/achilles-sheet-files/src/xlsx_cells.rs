//! What the importer read, as a new workbook. Formulas are stored the way a client would store
//! the text a person typed.

use std::collections::HashMap;

use achilles_office::OfficeError;
use achilles_sheet_calc::Stabilizer;
use achilles_sheet_codec::limits::{
    MAX_CELL_STYLES, MAX_FROZEN, MAX_MERGES, MAX_PROPS, MAX_SHEET_COLS, MAX_SHEET_NAME_UTF16,
};
use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Props, SheetState, Workbook as Structure, rules};
use ironcalc::base::expressions::lexer::LexerMode;
use ironcalc::base::expressions::parser::Parser;
use ironcalc::base::expressions::parser::stringify::to_english_string;
use ironcalc::base::expressions::types::CellReferenceRC;
use ironcalc::base::language::get_default_language;
use ironcalc::base::locale::get_default_locale;
use ironcalc::base::types::{
    ArrayKind, Cell, FormulaValue, SheetState as XlsxState, Workbook, Worksheet,
};

use crate::left_out::LeftOut;
use crate::new_sheet::{Budget, col_id, key, literal, push_sheet, row_id, sheet_of, within};
use crate::xlsx_lookups::Lookups;
use crate::xlsx_sheet::DAYS_1904;
use crate::xlsx_style::Styles;

pub(crate) fn workbook(
    book: &Workbook,
    date1904: bool,
    lookups: Lookups,
    dropped: &mut LeftOut,
) -> Result<RawWorkbook, OfficeError> {
    let mut budget = Budget::default();
    let mut sheets = Vec::with_capacity(book.worksheets.len());
    for sheet in &book.worksheets {
        let (rows, cols) = extent(sheet)?;
        sheets.push(sheet_of(rows, cols, &mut budget)?);
    }
    let structure = structure(book, &sheets);
    let names: Vec<String> = book.worksheets.iter().map(|s| s.name.clone()).collect();
    // Without the defined names: a name is printed as it stands, known or not, and looking one up
    // goes through them all.
    let mut parser = Parser::new(
        names,
        Vec::new(),
        book.tables.clone(),
        get_default_locale(),
        get_default_language(),
    );
    parser.set_lexer_mode(LexerMode::R1C1);
    let mut reader = Reader {
        stabilizer: Stabilizer::new(&structure),
        parser,
        styles: Styles::new(book),
        date1904,
        book,
        budget,
        dropped,
        lookups,
        merges: 0,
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
    for (index, (source, mut sheet)) in book.worksheets.iter().zip(sheets).enumerate() {
        reader.cells(index, source, &mut sheet)?;
        reader.layout(source, &mut sheet)?;
        if none_shown && index == 0 {
            sheet.state = SheetState::Visible;
        }
        sheet.name = Some(taken.claim(&source.name));
        push_sheet(&mut workbook, sheet);
    }
    reader.names(&mut workbook)?;
    workbook.styles = reader.styles.table;
    Ok(workbook)
}

/// The last row and column that hold content or belong to a merge.
fn extent(sheet: &Worksheet) -> Result<(u32, u32), OfficeError> {
    let (mut rows, mut cols) = (0, 0);
    for (row, col, cell) in sheet.sheet_data.cells() {
        let empty = matches!(cell.as_ref(), Cell::EmptyCell { .. });
        if !empty {
            rows = rows.max(row);
            cols = cols.max(col);
        }
    }
    for merge in &sheet.merged_cells {
        rows = rows.max(merge.row.saturating_add(merge.height - 1));
        cols = cols.max(merge.column.saturating_add(merge.width - 1));
    }
    let count = |n: i32| u32::try_from(n).map_err(|_| OfficeError::Invalid);
    Ok((count(rows)?, count(cols)?))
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
    parser: Parser<'a>,
    styles: Styles<'a>,
    date1904: bool,
    book: &'a Workbook,
    budget: Budget,
    dropped: &'a mut LeftOut,
    lookups: Lookups,
    merges: usize,
    props: usize,
    cell_styles: usize,
}

impl Reader<'_, '_> {
    fn cells(
        &mut self,
        index: usize,
        source: &Worksheet,
        sheet: &mut RawSheet,
    ) -> Result<(), OfficeError> {
        let (rows, cols) = (sheet.rows.len(), sheet.cols.len());
        for (row, col, cell) in source.sheet_data.cells() {
            let (Ok(row), Ok(col)) = (u32::try_from(row), u32::try_from(col)) else {
                return Err(OfficeError::Invalid);
            };
            if row == 0 || col == 0 || row as usize > rows || col as usize > cols {
                continue;
            }
            let format = cell.get_style();
            if let Some(id) = self.styles.id(format, self.dropped)? {
                self.cell_styles += 1;
                within(self.cell_styles, MAX_CELL_STYLES)?;
                sheet.cell_styles.push((key(row, col), id));
            }
            let at = CellReferenceRC {
                sheet: source.name.clone(),
                row: i32::try_from(row).map_err(|_| OfficeError::Invalid)?,
                column: i32::try_from(col).map_err(|_| OfficeError::Invalid)?,
            };
            if let Some(content) = self.content(index, source, &at, cell.as_ref())? {
                self.budget.cell(&content)?;
                sheet.cells.push((key(row, col), content));
            }
        }
        Ok(())
    }

    fn content(
        &mut self,
        index: usize,
        source: &Worksheet,
        at: &CellReferenceRC,
        cell: &Cell,
    ) -> Result<Option<RawCell>, OfficeError> {
        Ok(match cell {
            // What an array formula fills is calculated again from its anchor.
            Cell::EmptyCell { .. } | Cell::SpillCell { .. } => None,
            Cell::BooleanCell { v, .. } => Some(RawCell::Bool(*v)),
            Cell::NumberCell { v, s } => Some(self.number(*v, *s)?),
            Cell::ErrorCell { ei, .. } => Some(RawCell::Text(ei.to_string())),
            Cell::SharedString { si, .. } => {
                let text = usize::try_from(*si)
                    .ok()
                    .and_then(|si| self.book.shared_strings.get(si))
                    .ok_or(OfficeError::Invalid)?;
                text_cell(text)?
            }
            Cell::CellFormula { f, s, v } => match self.formula(index, source, *f, at) {
                Some(formula) => Some(RawCell::Text(formula)),
                None => self.cached(v, *s)?,
            },
            Cell::ArrayFormula {
                f, s, r, kind, v, ..
            } => match self.formula(index, source, *f, at) {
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

    /// The stored form of the formula of a cell, `None` for one a document does not hold, which
    /// is counted.
    fn formula(
        &mut self,
        index: usize,
        source: &Worksheet,
        formula: i32,
        at: &CellReferenceRC,
    ) -> Option<String> {
        let relative = usize::try_from(formula)
            .ok()
            .and_then(|f| source.shared_formulas.get(f));
        // A shared formula is parsed again for every cell that has it.
        let asked = relative.filter(|f| !f.is_empty() && self.lookups.reader(f));
        let stored = asked.and_then(|relative| {
            let node = self.parser.parse(relative, at);
            let typed = format!("={}", to_english_string(&node, at));
            self.stabilizer.to_stable(&typed, index).ok()
        });
        if stored.is_none() {
            self.dropped.add("formulas", 1);
        }
        stored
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
            FormulaValue::Error { ei, .. } => Some(RawCell::Text(ei.to_string())),
        })
    }

    /// Sizes, merges, frozen panes, the tab.
    fn layout(&mut self, source: &Worksheet, sheet: &mut RawSheet) -> Result<(), OfficeError> {
        let (rows, cols) = (sheet.rows.len(), sheet.cols.len());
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
                sheet.col_props.push((col_id(number), props.clone()));
            }
        }
        for merge in &source.merged_cells {
            self.merges += 1;
            within(self.merges, MAX_MERGES)?;
            let corner = |row: i32, col: i32| match (u32::try_from(row), u32::try_from(col)) {
                (Ok(row), Ok(col)) => Ok(key(row, col)),
                _ => Err(OfficeError::Invalid),
            };
            let last = corner(merge.row + merge.height - 1, merge.column + merge.width - 1)?;
            sheet.merges.insert(corner(merge.row, merge.column)?, last);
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
        Ok(())
    }

    fn names(&mut self, workbook: &mut RawWorkbook) -> Result<(), OfficeError> {
        let ids: HashMap<u32, usize> = self
            .book
            .worksheets
            .iter()
            .enumerate()
            .map(|(index, sheet)| (sheet.sheet_id, index))
            .collect();
        for name in &self.book.defined_names {
            let (scope, index) = match name.sheet_id {
                // The name of a chart sheet goes with it.
                Some(id) => match ids.get(&id) {
                    Some(index) => (workbook.order.get(*index), *index),
                    None => continue,
                },
                None => (None, workbook.order.len()),
            };
            let key = scope.map_or_else(
                || name.name.clone(),
                |sheet| format!("{sheet}/{}", name.name),
            );
            let named = rules::name_key(&key).is_ok() && rules::defined_name(&name.name).is_ok();
            let typed = format!("={}", name.formula);
            match self.stabilizer.to_stable(&typed, index) {
                Ok(formula) if named => {
                    self.budget.text(key.len() + formula.len())?;
                    workbook.names.insert(key, formula);
                }
                _ => self.dropped.add("formulas", 1),
            }
        }
        Ok(())
    }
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
