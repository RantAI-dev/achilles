//! The closed set of reaction emoji (docs/chat.md, W2-1 PR2). Exact strings, no normalization.
//! `apps/web/src/modules/chat/reactionSet.ts` holds the same list in the same order; the test below
//! fails when the two differ.

/// Every emoji a reaction may use.
pub const REACTION_SET: [&str; 60] = [
    "👍", "❤️", "😂", "🎉", "🙏", "👀", "🔥", "✅", "👏", "😮", "😢", "😡", "🤔", "🙌", "💯", "🚀",
    "👌", "😊", "😄", "😅", "🤣", "😍", "🥰", "😎", "🤩", "🥳", "😴", "🤯", "😬", "🙃", "😉", "🤗",
    "🤝", "💪", "👎", "✋", "👋", "🫡", "🙈", "💡", "⭐", "🌟", "✨", "⚡", "💥", "🎯", "🏆", "🥇",
    "📌", "📎", "📝", "📅", "⏰", "☕", "🍕", "🍻", "🌈", "☀️", "🌧️", "🌙",
];

/// At most this many distinct emoji on one message.
pub const MAX_DISTINCT_EMOJI_PER_MESSAGE: usize = 20;

/// Each reaction entry lists at most this many `userIds`; `count` stays exact.
pub const MAX_LISTED_REACTORS: usize = 50;

/// True when `value` is exactly one entry of [`REACTION_SET`].
pub fn is_reaction_emoji(value: &str) -> bool {
    REACTION_SET.contains(&value)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WEB_LIST: &str = include_str!("../../../apps/web/src/modules/chat/reactionSet.ts");

    fn web_entries() -> Option<Vec<String>> {
        let start = WEB_LIST.find("REACTION_SET = [")?;
        let body = &WEB_LIST[start..];
        let end = body.find("] as const")?;
        Some(
            body[..end]
                .split('\'')
                .enumerate()
                .filter(|(i, _)| i % 2 == 1)
                .map(|(_, entry)| entry.to_owned())
                .collect(),
        )
    }

    #[test]
    fn the_web_list_matches_this_one_exactly() {
        let rust: Vec<String> = REACTION_SET.iter().map(|e| (*e).to_owned()).collect();
        assert_eq!(web_entries(), Some(rust));
    }

    #[test]
    fn only_exact_entries_pass() {
        assert!(is_reaction_emoji("👍"));
        assert!(is_reaction_emoji("❤️"));
        assert!(!is_reaction_emoji("❤"));
        assert!(!is_reaction_emoji("ok"));
        assert!(!is_reaction_emoji(""));
    }
}
