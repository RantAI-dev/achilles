// The closed set of reaction emoji (docs/chat.md, W2-1 PR2). Exact strings, no normalization: each
// entry is written with or without U+FE0F exactly as listed. crates/achilles-message/src/reactions.rs
// holds the same list in the same order, and a Rust unit test compares the two.
export const REACTION_SET = [
  '👍', '❤️', '😂', '🎉', '🙏', '👀', '🔥', '✅', '👏', '😮',
  '😢', '😡', '🤔', '🙌', '💯', '🚀', '👌', '😊', '😄', '😅',
  '🤣', '😍', '🥰', '😎', '🤩', '🥳', '😴', '🤯', '😬', '🙃',
  '😉', '🤗', '🤝', '💪', '👎', '✋', '👋', '🫡', '🙈', '💡',
  '⭐', '🌟', '✨', '⚡', '💥', '🎯', '🏆', '🥇', '📌', '📎',
  '📝', '📅', '⏰', '☕', '🍕', '🍻', '🌈', '☀️', '🌧️', '🌙',
] as const;

export type ReactionEmoji = (typeof REACTION_SET)[number];

/** The six emoji the picker offers first. */
export const QUICK_REACTIONS: readonly ReactionEmoji[] = ['👍', '❤️', '😂', '🎉', '🙏', '👀'];

export function isReactionEmoji(value: string): value is ReactionEmoji {
  return (REACTION_SET as readonly string[]).includes(value);
}
