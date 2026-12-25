//! The attributes of a person after a change. The limit on their size counts all of them.

use std::collections::HashMap;

/// `there` with `changes` added. An empty value takes an attribute away.
pub(crate) fn merged(
    mut there: HashMap<String, String>,
    changes: &HashMap<String, String>,
) -> HashMap<String, String> {
    for (key, value) in changes {
        if value.is_empty() {
            there.remove(key);
        } else {
            there.insert(key.clone(), value.clone());
        }
    }
    there
}

/// Bytes of all keys and values.
pub(crate) fn size(attributes: &HashMap<String, String>) -> usize {
    attributes.iter().map(|(k, v)| k.len() + v.len()).sum()
}
