//! Level styles: what the text of each of the nine levels of a body looks like.

use crate::limits::MAX_LEVEL_STYLES;
use crate::text::TextProps;
use crate::value::{Plain, RuleError, entries, list};

/// Every key a level style may have.
const KEYS: usize = 16;

/// 1 to 9 maps, for levels 0 to 8.
pub fn levels<'a, V: Plain<'a>>(value: V) -> Result<Vec<TextProps>, RuleError> {
    let styles = list(value, 1, MAX_LEVEL_STYLES)?;
    styles.into_iter().map(level_style).collect()
}

fn level_style<'a, V: Plain<'a>>(value: V) -> Result<TextProps, RuleError> {
    let mut props = TextProps::default();
    for (key, item) in entries(value, KEYS)? {
        props.set(key, item)?;
    }
    Ok(props)
}
