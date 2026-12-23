//! What things are called: ids, the key of a cell, positions, names and fonts.

use crate::limits::{MAX_ALT_UTF16, MAX_FONT_UTF16, MAX_ID_LEN, MAX_NAME_UTF16, MAX_POSITION_LEN};
use crate::value::{Plain, RuleError, require, text, units};

/// The fonts of the theme.
pub const THEME_FONTS: [&str; 2] = ["+major", "+minor"];

/// 1 to 16 characters of `[A-Za-z0-9_-]`.
#[must_use]
pub fn is_id(text: &str) -> bool {
    (1..=MAX_ID_LEN).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// A value that is an id.
pub fn id<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    let text = text(value)?;
    require(is_id(text))?;
    Ok(text)
}

/// The row id, column id and nonce of a `rowId:colId:nonce` key.
#[must_use]
pub fn split_cell_key(key: &str) -> Option<(&str, &str, &str)> {
    // Three ids and two colons: nothing longer is searched.
    if key.len() > 3 * MAX_ID_LEN + 2 {
        return None;
    }
    let (row, rest) = key.split_once(':')?;
    let (col, nonce) = rest.split_once(':')?;
    (is_id(row) && is_id(col) && is_id(nonce)).then_some((row, col, nonce))
}

/// 1 to 256 characters of `[0-9A-Za-z]`, the last one not `0`.
#[must_use]
pub fn is_position(text: &str) -> bool {
    (1..=MAX_POSITION_LEN).contains(&text.len())
        && text.bytes().all(|byte| byte.is_ascii_alphanumeric())
        && !text.ends_with('0')
}

/// A value that is a position.
pub fn position<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    let text = text(value)?;
    if text.len() > MAX_POSITION_LEN {
        return Err(RuleError::TooLong);
    }
    require(is_position(text))?;
    Ok(text)
}

/// A text of 1 to `max` UTF-16 units without control characters.
pub(crate) fn printable<'a>(value: impl Plain<'a>, max: usize) -> Result<&'a str, RuleError> {
    let text = text(value)?;
    units(text, max)?;
    require(!text.contains(char::is_control))?;
    Ok(text)
}

/// The name of a page or element.
pub fn name<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    printable(value, MAX_NAME_UTF16)
}

/// The alternative text of an element, which may have more than one line: the line feed is the one
/// control character it takes.
pub fn alt<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    let text = text(value)?;
    units(text, MAX_ALT_UTF16)?;
    require(!text.contains(|c: char| c.is_control() && c != '\n'))?;
    Ok(text)
}

/// A font, or `+major` or `+minor` for one of the theme.
pub fn font<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    printable(value, MAX_FONT_UTF16)
}

/// A font that is a real one, as the theme itself names.
pub(crate) fn real_font<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    let text = font(value)?;
    require(!THEME_FONTS.contains(&text))?;
    Ok(text)
}
