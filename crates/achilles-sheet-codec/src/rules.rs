//! The value rules of the schema, one function each. The handler refuses with them and the reading
//! side builds with them.

use crate::formula::{self, FormulaError};
use crate::ids::is_id;
use crate::limits::{
    MAX_FROZEN, MAX_NAME_KEY_BYTES, MAX_NAME_LEN, MAX_SETTING_LEN, MAX_SHEET_NAME_UTF16,
    MAX_SIZE_PX, MAX_TEXT_UTF16,
};

/// Why a value breaks its rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum RuleError {
    #[error("the value is not allowed here")]
    Invalid,
    #[error("the text or formula is too long")]
    TooLong,
}

impl From<FormulaError> for RuleError {
    fn from(error: FormulaError) -> Self {
        match error {
            FormulaError::TooLong => Self::TooLong,
            _ => Self::Invalid,
        }
    }
}

pub(crate) fn require(holds: bool) -> Result<(), RuleError> {
    if holds {
        Ok(())
    } else {
        Err(RuleError::Invalid)
    }
}

/// Whether `text` has at most `max` UTF-16 units. It reads no further than one unit past.
pub(crate) fn within_utf16(text: &str, max: usize) -> bool {
    text.len() <= max || text.encode_utf16().nth(max).is_none()
}

/// A string of a cell: a formula when it starts with `=`, else literal text, which a leading `'`
/// is not part of. An empty string is refused: a cleared cell has no entry.
pub fn cell_text(text: &str) -> Result<(), RuleError> {
    require(!text.is_empty())?;
    if text.starts_with('=') {
        formula::check(text)?;
    } else if !within_utf16(text.strip_prefix('\'').unwrap_or(text), MAX_TEXT_UTF16) {
        return Err(RuleError::TooLong);
    }
    Ok(())
}

/// A number of a cell is finite.
pub fn number(value: f64) -> Result<(), RuleError> {
    require(value.is_finite())
}

/// The name of a sheet.
pub fn sheet_name(name: &str) -> Result<(), RuleError> {
    require(!name.is_empty())?;
    if !within_utf16(name, MAX_SHEET_NAME_UTF16) {
        return Err(RuleError::TooLong);
    }
    let barred = |c: char| c.is_control() || "[]:*?/\\`".contains(c);
    require(!name.contains(barred) && !name.starts_with('\'') && !name.ends_with('\''))
}

/// `#RRGGBB`.
pub fn color(text: &str) -> Result<(), RuleError> {
    require(
        text.strip_prefix('#')
            .is_some_and(|hex| hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit())),
    )
}

/// `frozenRows` and `frozenCols`: a whole number from 0 to 1,000.
pub fn frozen(value: f64) -> Result<u32, RuleError> {
    require(value.fract() == 0.0 && (0.0..=f64::from(MAX_FROZEN)).contains(&value))?;
    Ok(value as u32)
}

/// The height of a row or the width of a column: above 0, at most 2,500 px.
pub fn size_px(value: f64) -> Result<f64, RuleError> {
    require(value > 0.0 && value <= MAX_SIZE_PX)?;
    Ok(value)
}

/// A text of 1 to `max` characters.
pub(crate) fn characters(text: &str, max: usize) -> Result<(), RuleError> {
    require(!text.is_empty())?;
    if text.chars().nth(max).is_some() {
        return Err(RuleError::TooLong);
    }
    Ok(())
}

/// A defined name: a letter, `_` or `\`, then letters, digits, `.` and `_`.
pub fn defined_name(name: &str) -> Result<(), RuleError> {
    characters(name, MAX_NAME_LEN)?;
    let mut chars = name.chars();
    let first = chars
        .next()
        .is_some_and(|c| c.is_alphabetic() || matches!(c, '_' | '\\'));
    require(
        first && chars.all(|c| c.is_alphabetic() || c.is_ascii_digit() || matches!(c, '.' | '_')),
    )
}

/// A key of `names`: `name`, or `sheetId/name`. Gives the sheet id and the name.
pub fn name_key(key: &str) -> Result<(Option<&str>, &str), RuleError> {
    if key.len() > MAX_NAME_KEY_BYTES {
        return Err(RuleError::TooLong);
    }
    let (sheet, name) = match key.split_once('/') {
        Some((sheet, name)) => (Some(sheet), name),
        None => (None, key),
    };
    require(sheet.is_none_or(is_id))?;
    defined_name(name)?;
    Ok((sheet, name))
}

/// `settings.locale` and `settings.timeZone`.
pub fn setting(value: &str) -> Result<(), RuleError> {
    characters(value, MAX_SETTING_LEN)?;
    require(
        value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'/' | b'-')),
    )
}
