//! The stored form of a formula: the text of an Excel formula in the English locale in which every
//! reference is a token of ids between backticks.
//!
//! Outside `"..."` strings a backtick opens a token that ends at the next backtick:
//! cell `[sheet!]R,C`, range `[sheet!]R,C:R,C`, whole columns `[sheet!],C:,C`, whole rows
//! `[sheet!]R,:R,`, where `R` is `[$](rowId|#n)` and `C` is `[$](colId|#n)`. `#n` is a fixed
//! 1-based position, without leading zeros, at most [`crate::limits::MAX_REF_ROW`] for a row and
//! [`crate::limits::MAX_REF_COL`] for a column. A sheet and an id are 1 to 16 of `[A-Za-z0-9_-]`.
use std::ops::Range;

use crate::ids::is_id;
use crate::limits::{MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16, MAX_REF_COL, MAX_REF_ROW};

/// Why a text is not a stored formula.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum FormulaError {
    #[error("a formula starts with =")]
    NotAFormula,
    #[error("the formula is too long")]
    TooLong,
    #[error("brackets are nested too deep")]
    TooDeep,
    #[error("a bracket closes more than was opened")]
    Unbalanced,
    #[error("the formula holds a control character")]
    ControlCharacter,
    #[error("a reference token has no closing backtick")]
    UnterminatedToken,
    #[error("a reference token is not one of the four shapes")]
    BadToken,
}

/// Where one end of a reference sits on an axis.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum At {
    /// The id of a row or column.
    Id(String),
    /// `#n`: a fixed 1-based position.
    Index(u32),
}

/// One row or column of a reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Coord {
    /// Written with `$`. It does not change what the reference resolves to.
    pub absolute: bool,
    pub at: At,
}

/// One cell of a reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Corner {
    pub row: Coord,
    pub col: Coord,
}

/// The four shapes of a token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reference {
    Cell(Corner),
    Range(Corner, Corner),
    Columns(Coord, Coord),
    Rows(Coord, Coord),
}

/// One reference token of a formula.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    /// The bytes of the token in the formula, both backticks included.
    pub range: Range<usize>,
    /// The sheet id before `!`; `None` means the formula's own sheet.
    pub sheet: Option<String>,
    pub reference: Reference,
}

/// Checks the stored form. This is all the server checks of a formula: one that IronCalc cannot
/// parse is stored and shows an error.
pub fn check(formula: &str) -> Result<(), FormulaError> {
    scan(formula, |_| {})
}

/// The reference tokens of a formula, in order. A text that [`check`] refuses is the same error.
pub fn tokens(formula: &str) -> Result<Vec<Token>, FormulaError> {
    let mut found = Vec::new();
    scan(formula, |token| found.push(token))?;
    Ok(found)
}

/// One pass over the formula: the first thing wrong, in text order, is the error.
fn scan(formula: &str, mut found: impl FnMut(Token)) -> Result<(), FormulaError> {
    if !formula.starts_with('=') {
        return Err(FormulaError::NotAFormula);
    }
    // The byte length bounds the UTF-16 length, so a huge text is not counted unit by unit.
    if formula.len() > MAX_FORMULA_UTF16 && formula.encode_utf16().nth(MAX_FORMULA_UTF16).is_some()
    {
        return Err(FormulaError::TooLong);
    }
    let mut in_string = false;
    let mut depth = 0_usize;
    // The byte of the backtick that opened the token being read.
    let mut open: Option<usize> = None;
    for (at, character) in formula.char_indices() {
        if character.is_control() && !matches!(character, '\n' | '\t') {
            return Err(FormulaError::ControlCharacter);
        }
        if let Some(start) = open {
            if character == '`' {
                let body = formula.get(start + 1..at).ok_or(FormulaError::BadToken)?;
                let (sheet, reference) = parse_token(body).ok_or(FormulaError::BadToken)?;
                found(Token {
                    range: start..at + 1,
                    sheet,
                    reference,
                });
                open = None;
            }
        } else if in_string {
            // A doubled quote closes and opens again.
            in_string = character != '"';
        } else {
            match character {
                '"' => in_string = true,
                '`' => open = Some(at),
                '(' | '{' => {
                    depth += 1;
                    if depth > MAX_FORMULA_DEPTH {
                        return Err(FormulaError::TooDeep);
                    }
                }
                ')' | '}' => depth = depth.checked_sub(1).ok_or(FormulaError::Unbalanced)?,
                _ => {}
            }
        }
    }
    match open {
        Some(_) => Err(FormulaError::UnterminatedToken),
        None => Ok(()),
    }
}

/// The text between the backticks.
fn parse_token(body: &str) -> Option<(Option<String>, Reference)> {
    let (sheet, rest) = match body.split_once('!') {
        Some((sheet, rest)) if is_id(sheet) => (Some(sheet.to_owned()), rest),
        Some(_) => return None,
        None => (None, body),
    };
    let reference = match rest.split_once(':') {
        None => {
            let (row, col) = rest.split_once(',')?;
            Reference::Cell(corner(row, col)?)
        }
        Some((first, last)) => {
            let (row, col) = first.split_once(',')?;
            let (last_row, last_col) = last.split_once(',')?;
            match (row, col, last_row, last_col) {
                ("", col, "", last_col) => {
                    Reference::Columns(coord(col, MAX_REF_COL)?, coord(last_col, MAX_REF_COL)?)
                }
                (row, "", last_row, "") => {
                    Reference::Rows(coord(row, MAX_REF_ROW)?, coord(last_row, MAX_REF_ROW)?)
                }
                _ => Reference::Range(corner(row, col)?, corner(last_row, last_col)?),
            }
        }
    };
    Some((sheet, reference))
}

fn corner(row: &str, col: &str) -> Option<Corner> {
    Some(Corner {
        row: coord(row, MAX_REF_ROW)?,
        col: coord(col, MAX_REF_COL)?,
    })
}

/// `[$](id|#n)`. A further `,` or `:` in the text is not part of an id or a number.
fn coord(text: &str, max: u32) -> Option<Coord> {
    let (absolute, text) = match text.strip_prefix('$') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    let at = match text.strip_prefix('#') {
        Some(digits) => {
            // `u32::from_str` would also take a sign and leading zeros.
            if digits.starts_with('0') || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            let n = digits.parse().ok().filter(|n| *n <= max)?;
            At::Index(n)
        }
        None if is_id(text) => At::Id(text.to_owned()),
        None => return None,
    };
    Some(Coord { absolute, at })
}
