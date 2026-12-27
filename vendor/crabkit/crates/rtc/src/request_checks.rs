//! Limits on what a request may say, for every way it can come in.

use std::collections::HashMap;

/// Whether only a server may write this attribute, with a token or the server API.
pub fn is_kept_for_servers(key: &str) -> bool {
    key.starts_with("lk.rtc.")
}

/// Bytes of the keys and values in `current` after `update`, where an empty value
/// removes its key. LiveKit counts the keys that begin with `lk.` for themselves,
/// with a limit of 2 KiB. Here they count like any other: this server writes no
/// attribute itself, so each one comes from a token, a client or the API.
fn merged_attributes_size(current: &HashMap<String, String>, update: &HashMap<String, String>) -> usize {
    let kept = current.iter().filter(|(k, _)| !update.contains_key(*k));
    kept.chain(update.iter().filter(|(_, v)| !v.is_empty())).map(|(k, v)| k.len() + v.len()).sum()
}

/// Whether the attributes of a participant stay within the limit with `update`
/// added. The one check for a join, a client's own update and one by the API.
pub(crate) fn attributes_fit(
    limit: &crabkit_config::LimitConfig,
    current: &HashMap<String, String>,
    update: &HashMap<String, String>,
) -> bool {
    let max = limit.max_attributes_size as usize;
    max == 0 || merged_attributes_size(current, update) <= max
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merged_attribute_size() {
        let cur: HashMap<String, String> = [("a".into(), "1234".into()), ("lk.x".into(), "zzzz".into())].into();
        let upd: HashMap<String, String> = [("a".into(), String::new()), ("b".into(), "12".into())].into();
        assert_eq!(merged_attributes_size(&cur, &upd), 8 + 3);
        let upd: HashMap<String, String> = [("c".into(), "1".into())].into();
        assert_eq!(merged_attributes_size(&cur, &upd), 5 + 8 + 2);
    }
}
