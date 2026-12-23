//! The ids of sheets, rows, columns and styles, and the `row:col` key of a cell.

use crate::limits::MAX_ID_LEN;

/// 1 to 16 characters of `[A-Za-z0-9_-]`.
#[must_use]
pub fn is_id(text: &str) -> bool {
    (1..=MAX_ID_LEN).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// The row id and column id of a `row:col` key.
#[must_use]
pub fn split_key(key: &str) -> Option<(&str, &str)> {
    let (row, col) = key.split_once(':')?;
    (is_id(row) && is_id(col)).then_some((row, col))
}
