//! A formula as typed to its stored form.

use achilles_sheet_codec::Workbook;
use achilles_sheet_codec::formula::FormulaError;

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
/// # Errors
///
/// [`StableError`] when the text is not a formula, holds a backtick outside a string, or its stored
/// form is one the document refuses.
#[expect(clippy::todo, reason = "the body comes with the build")]
pub fn to_stable(formula: &str, workbook: &Workbook, sheet: usize) -> Result<String, StableError> {
    let _ = (formula, workbook, sheet);
    todo!()
}
