//! A formula as typed to its stored form.

use std::cell::OnceCell;
use std::collections::HashMap;

use achilles_sheet_codec::formula::{self, FormulaError};
use achilles_sheet_codec::limits::{MAX_REF_COL, MAX_REF_ROW};
use achilles_sheet_codec::{Axis, Workbook};
use ironcalc_base::expressions::token::TokenType;
use ironcalc_base::expressions::types::ParsedReference;

use crate::lex::{Lexed, lex};

/// Why a typed text has no stored form.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum StableError {
    /// A backtick outside a string opens a reference token in the stored form, so typed text must
    /// not bring its own.
    #[error("a formula holds no backtick outside a string")]
    Backtick,
    /// The stored form breaks a rule of [`achilles_sheet_codec::formula::check`].
    #[error(transparent)]
    Formula(#[from] FormulaError),
}

/// The stored form of an A1 formula typed on the sheet at index `sheet`: every reference that
/// IronCalc's lexer finds becomes a token of ids, and the rest of the text stays byte for byte.
///
/// A sheet name is matched without regard to case. A reference to a sheet that does not exist is
/// written `#REF!`. A workbook-wide name has no sheet of its own: pass an index past the last
/// sheet, and a reference without a sheet is written `#REF!`. In a formula with a token the lexer
/// reads as illegal, the whole text stays as typed.
///
/// One call costs one walk over the text, over the sheet names and over the axes of each sheet it
/// refers to. For many formulas of one workbook, keep one [`Stabilizer`].
///
/// # Errors
///
/// [`StableError`] when the text is not a formula, holds a backtick outside a string, or its stored
/// form is one the document refuses.
pub fn to_stable(formula: &str, workbook: &Workbook, sheet: usize) -> Result<String, StableError> {
    Stabilizer::new(workbook).to_stable(formula, sheet)
}

#[cfg(test)]
thread_local! {
    /// How often the axes of a sheet were read.
    pub(crate) static AXES_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The live ids of the rows and of the columns of one sheet, in order.
type Live<'a> = (Vec<&'a str>, Vec<&'a str>);

/// Writes the stored form of many formulas typed in one workbook: the sheet names and the axes of
/// a sheet are read at the first reference that needs them, and kept.
#[derive(Debug)]
pub struct Stabilizer<'a> {
    workbook: &'a Workbook,
    /// The sheet of each name in lower case.
    names: OnceCell<HashMap<String, usize>>,
    axes: Vec<OnceCell<Live<'a>>>,
}

impl<'a> Stabilizer<'a> {
    #[must_use]
    pub fn new(workbook: &'a Workbook) -> Self {
        Self {
            workbook,
            names: OnceCell::new(),
            axes: workbook.sheets.iter().map(|_| OnceCell::new()).collect(),
        }
    }

    /// As [`to_stable`].
    ///
    /// # Errors
    ///
    /// As [`to_stable`].
    pub fn to_stable(&self, formula: &str, sheet: usize) -> Result<String, StableError> {
        if !formula.starts_with('=') {
            return Err(FormulaError::NotAFormula.into());
        }
        let lexed = lex(formula)
            .filter(|lexed| {
                !lexed
                    .iter()
                    .any(|one| matches!(one.token, TokenType::Illegal(_)))
            })
            .unwrap_or_default();
        let (stored, written) = self.replace(sheet, formula, &lexed);
        // A backtick the author typed shows as a token nobody wrote here, or as no stored form.
        let found = match formula::tokens(&stored) {
            Ok(found) => found,
            Err(FormulaError::UnterminatedToken | FormulaError::BadToken) => {
                return Err(StableError::Backtick);
            }
            Err(other) => return Err(other.into()),
        };
        if found.iter().map(|token| token.range.start).ne(written) {
            return Err(StableError::Backtick);
        }
        Ok(stored)
    }

    /// The text with a token or `#REF!` over each reference, and the bytes each token starts at.
    fn replace(&self, own: usize, formula: &str, lexed: &[Lexed]) -> (String, Vec<usize>) {
        let mut stored = String::with_capacity(formula.len());
        let mut written = Vec::new();
        let mut from = 0;
        for one in lexed {
            let token = match &one.token {
                TokenType::Reference {
                    sheet,
                    row,
                    column,
                    absolute_column,
                    absolute_row,
                } => {
                    let at = ParsedReference {
                        row: *row,
                        column: *column,
                        absolute_row: *absolute_row,
                        absolute_column: *absolute_column,
                    };
                    self.token(own, sheet.as_deref(), &at, None)
                }
                TokenType::Range { sheet, left, right } => {
                    self.token(own, sheet.as_deref(), left, Some(right))
                }
                _ => continue,
            };
            stored.push_str(formula.get(from..one.range.start).unwrap_or_default());
            match token {
                Some(body) => {
                    written.push(stored.len());
                    stored.push('`');
                    stored.push_str(&body);
                    stored.push('`');
                }
                None => stored.push_str("#REF!"),
            }
            from = one.range.end;
        }
        stored.push_str(formula.get(from..).unwrap_or_default());
        (stored, written)
    }

    /// The text between the backticks, or `None` for a reference to nothing.
    fn token(
        &self,
        own: usize,
        sheet: Option<&str>,
        first: &ParsedReference,
        last: Option<&ParsedReference>,
    ) -> Option<String> {
        let (index, prefix) = match sheet {
            Some(name) => {
                let index = *self.names().get(&name.to_lowercase())?;
                let id = &self.workbook.sheets.get(index)?.id;
                (index, format!("{id}!"))
            }
            None => (own, String::new()),
        };
        let (rows, cols) = self.live(index)?;
        let row = |end: &ParsedReference| coord(rows, end.row, end.absolute_row, MAX_REF_ROW);
        let col = |end: &ParsedReference| coord(cols, end.column, end.absolute_column, MAX_REF_COL);
        let cell = |end: &ParsedReference| Some(format!("{},{}", row(end)?, col(end)?));
        let Some(last) = last else {
            return Some(format!("{prefix}{}", cell(first)?));
        };
        // As IronCalc tells them apart: absolute from one edge of the sheet to the other.
        let whole = |a: (bool, i32), b: (bool, i32), max: u32| {
            a == (true, 1) && b.0 && u32::try_from(b.1) == Ok(max)
        };
        let body = if whole(
            (first.absolute_row, first.row),
            (last.absolute_row, last.row),
            MAX_REF_ROW,
        ) {
            format!(",{}:,{}", col(first)?, col(last)?)
        } else if whole(
            (first.absolute_column, first.column),
            (last.absolute_column, last.column),
            MAX_REF_COL,
        ) {
            format!("{},:{},", row(first)?, row(last)?)
        } else {
            format!("{}:{}", cell(first)?, cell(last)?)
        };
        Some(format!("{prefix}{body}"))
    }

    fn names(&self) -> &HashMap<String, usize> {
        self.names.get_or_init(|| {
            let mut names = HashMap::with_capacity(self.workbook.sheets.len());
            for (index, sheet) in self.workbook.sheets.iter().enumerate() {
                names.entry(sheet.name.to_lowercase()).or_insert(index);
            }
            names
        })
    }

    fn live(&self, index: usize) -> Option<&Live<'a>> {
        let sheet = self.workbook.sheets.get(index)?;
        let ids = |axis: &'a [Axis]| {
            axis.iter()
                .filter(|one| one.live)
                .map(|one| one.id.as_str())
                .collect()
        };
        Some(self.axes.get(index)?.get_or_init(|| {
            #[cfg(test)]
            AXES_READ.set(AXES_READ.get() + 1);
            (ids(&sheet.rows), ids(&sheet.cols))
        }))
    }
}

/// `[$]id` of the `number`-th live row or column, `[$]#number` past the last one.
fn coord(live: &[&str], number: i32, absolute: bool, max: u32) -> Option<String> {
    let number = u32::try_from(number)
        .ok()
        .filter(|n| (1..=max).contains(n))?;
    let mark = if absolute { "$" } else { "" };
    let at = usize::try_from(number - 1).ok()?;
    Some(match live.get(at) {
        Some(id) => format!("{mark}{id}"),
        None => format!("{mark}#{number}"),
    })
}
