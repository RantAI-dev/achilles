//! IronCalc's model of a workbook.

use std::collections::{HashMap, HashSet};

use achilles_sheet_codec::limits::{MAX_ARRAY_CELLS, MAX_WORKBOOK_ARRAY_CELLS};
use achilles_sheet_codec::limits::{MAX_REF_COL, MAX_REF_ROW};
use achilles_sheet_codec::{CellContent, Pos, Resolver, Sheet, Workbook};
use ironcalc_base::Model;
use ironcalc_base::expressions::token::TokenType;
use ironcalc_base::expressions::utils::{is_valid_identifier, quote_name};
use ironcalc_base::types::{DefinedName, MergedCell, Row, Worksheet};

use crate::a1::write_a1;
use crate::engine_text::{REFUSED, calls_a_panicking_function, engine_text_within};
use crate::lex::lex;

/// The engine's model of the workbook, not yet calculated. A formula nested past `max_nesting` is
/// refused. With `refuse_panicking`, a formula that calls one of
/// [`PANICS_ON_A_VALUE`](crate::engine_text::PANICS_ON_A_VALUE) is `#NUM!` instead.
pub(crate) fn build(
    workbook: &Workbook,
    refuse_panicking: bool,
    max_nesting: usize,
) -> Result<Model<'static>, String> {
    let resolver = workbook.resolver();
    let names = sheet_names(&workbook.sheets);
    let mut frame = Model::new_empty("workbook", "en", "UTC", "en")?.workbook;
    let blank = frame.worksheets.pop().ok_or("the engine made no sheet")?;
    frame.worksheets = names
        .iter()
        .zip(1..)
        .map(|(name, sheet_id)| Worksheet {
            name: name.clone(),
            sheet_id,
            ..blank.clone()
        })
        .collect();
    // Before any cell: a cell written while its name is unknown is taken to give one value.
    frame.defined_names = defined_names(workbook, &resolver, &names);
    let mut model = Model::from_workbook(frame, "en")?;
    let name_of = |index: usize| names.get(index).map(String::as_str);
    let mut array_cells = 0;
    for ((index, engine), sheet) in (0..).zip(0..).zip(&workbook.sheets) {
        let engine_formula = |stored: &str| {
            let a1 = write_a1(stored, &resolver, index, &name_of);
            // The whole cell is in error, so that no `IFERROR` around it gives a value.
            if a1.bare {
                return "=#REF!".to_owned();
            }
            let text = engine_text_within(a1.text, max_nesting);
            if refuse_panicking && calls_a_panicking_function(&text) {
                "=#NUM!".to_owned()
            } else {
                text
            }
        };
        for (at, content) in &sheet.cells {
            let Some((row, column)) = place(*at) else {
                continue;
            };
            match content {
                CellContent::Number(number) => {
                    model.update_cell_with_number(engine, row, column, *number)
                }
                CellContent::Bool(flag) => model.update_cell_with_bool(engine, row, column, *flag),
                CellContent::Text(text) => model.update_cell_with_text(engine, row, column, text),
                CellContent::Formula { formula } => {
                    model.update_cell_with_formula(engine, row, column, engine_formula(formula))
                }
                CellContent::Array { formula, to } => {
                    let area = extent(*at, *to).filter(|(width, height)| {
                        // As the projection counts them: an array that is its anchor alone,
                        // as one cut back to it is, takes none of the workbook's cells, and
                        // neither does one that is not filled.
                        let cells = u64::from(*width) * u64::from(*height);
                        let taken = if cells == 1 { 0 } else { cells };
                        let fits = taken <= MAX_ARRAY_CELLS
                            && array_cells + taken <= MAX_WORKBOOK_ARRAY_CELLS;
                        if fits {
                            array_cells += taken;
                        }
                        fits
                    });
                    // A larger area than a document holds is not filled.
                    let (text, (width, height)) = match area {
                        Some(area) => (engine_formula(formula), area),
                        None => (REFUSED.to_owned(), (1, 1)),
                    };
                    let width = i32::try_from(width).map_err(|error| error.to_string())?;
                    let height = i32::try_from(height).map_err(|error| error.to_string())?;
                    model.set_user_array_formula(engine, row, column, width, height, &text)
                }
            }?;
        }
        let worksheet = model.workbook.worksheet_mut(engine)?;
        // After the cells: the engine looks through every merge and row for each cell it writes.
        worksheet.merged_cells = merges(sheet);
        worksheet.rows = hidden_rows(sheet);
    }
    Ok(model)
}

/// Each sheet's name in the engine: its own, or a made one where the engine would take it for an
/// earlier sheet's, as it compares them in upper case.
fn sheet_names(sheets: &[Sheet]) -> Vec<String> {
    let mut upper = HashSet::with_capacity(sheets.len());
    let mut made = 0_usize;
    sheets
        .iter()
        .map(|sheet| {
            let mut name = sheet.name.clone();
            while name.is_empty() || upper.contains(&name.to_uppercase()) {
                made += 1;
                name = format!("_sheet{made}");
            }
            upper.insert(name.to_uppercase());
            name
        })
        .collect()
}

/// The names the engine takes: an identifier for one reference. It defines no other, so a formula
/// that uses one shows `#NAME?`.
fn defined_names(
    workbook: &Workbook,
    resolver: &Resolver<'_>,
    sheet_names: &[String],
) -> Vec<DefinedName> {
    let sheets: HashMap<&str, usize> = workbook
        .sheets
        .iter()
        .map(|sheet| sheet.id.as_str())
        .zip(0..)
        .collect();
    let name_of = |index: usize| sheet_names.get(index).map(String::as_str);
    let mut taken = HashSet::new();
    workbook
        .names
        .iter()
        .filter_map(|name| {
            if !is_valid_identifier(&name.name) {
                return None;
            }
            let scope = match &name.sheet {
                Some(id) => Some(*sheets.get(id.as_str())?),
                None => None,
            };
            let own = scope.unwrap_or(workbook.sheets.len());
            let a1 = write_a1(&name.formula, resolver, own, &name_of).text;
            let formula = a1.strip_prefix('=')?.trim();
            let formula = match lex(formula)?.as_slice() {
                [one] if one.range == (0..formula.len()) => match &one.token {
                    TokenType::Reference { sheet, .. } | TokenType::Range { sheet, .. } => {
                        match sheet {
                            Some(_) => formula.to_owned(),
                            // A name of the whole workbook has no sheet of its own to add.
                            None => format!("{}!{formula}", quote_name(name_of(own)?)),
                        }
                    }
                    _ => return None,
                },
                _ => return None,
            };
            let sheet_id = scope.and_then(|index| u32::try_from(index + 1).ok());
            taken
                .insert((sheet_id, name.name.to_lowercase()))
                .then(|| DefinedName {
                    name: name.name.clone(),
                    formula,
                    sheet_id,
                })
        })
        .collect()
}

/// The engine's row and column of a position on the grid.
fn place(at: Pos) -> Option<(i32, i32)> {
    let row = (1..=MAX_REF_ROW).contains(&at.row).then_some(at.row)?;
    let col = (1..=MAX_REF_COL).contains(&at.col).then_some(at.col)?;
    Some((i32::try_from(row).ok()?, i32::try_from(col).ok()?))
}

/// The width and height from `first` to `last`, when `last` is on the grid and not before it.
fn extent(first: Pos, last: Pos) -> Option<(u32, u32)> {
    place(last)?;
    let width = last.col.checked_sub(first.col)? + 1;
    let height = last.row.checked_sub(first.row)? + 1;
    Some((width, height))
}

fn merges(sheet: &Sheet) -> Vec<MergedCell> {
    sheet
        .merges
        .iter()
        .filter_map(|area| {
            let first = Pos::new(area.top, area.left);
            let (row, column) = place(first)?;
            let (width, height) = extent(first, Pos::new(area.bottom, area.right))?;
            Some(MergedCell {
                row,
                column,
                width: i32::try_from(width).ok()?,
                height: i32::try_from(height).ok()?,
            })
        })
        .collect()
}

/// `SUBTOTAL` leaves hidden rows out of some of its sums.
fn hidden_rows(sheet: &Sheet) -> Vec<Row> {
    sheet
        .rows
        .iter()
        .filter(|row| row.live)
        .zip(1..)
        .filter(|(row, _)| {
            sheet
                .row_props
                .get(&row.id)
                .is_some_and(|props| props.hidden)
        })
        .map(|(_, r)| Row {
            r,
            height: 0.0,
            custom_format: false,
            custom_height: false,
            s: 0,
            hidden: true,
        })
        .collect()
}
