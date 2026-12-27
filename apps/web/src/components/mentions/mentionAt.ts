// The `@name` being typed before the caret, and matching which picked mentions remain in text.

const LOOK_BACK = 42;
// After a space or a bracket, so an address is no mention. A name may hold single spaces.
const TYPED = /(?:^|[\s([{'"“])@((?:[^\s@\ufffc](?:(?!\s\s)[^@\n\ufffc]){0,39})?)$/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

export interface Typed {
  /** Where the `@` stands in `before`. */
  start: number;
  query: string;
}

export interface MentionPerson {
  id: string;
  displayName: string;
  isGuest?: boolean;
}

export function mentionAt(before: string): Typed | null {
  const from = Math.max(0, before.length - LOOK_BACK);
  const match = TYPED.exec(before.slice(from));
  if (!match) return null;
  const query = match[1];
  return { start: before.length - query.length - 1, query };
}

/** A name with a space that nobody has is just text, so the list gets out of the way. */
export const worthShowing = (query: string, found: number, loading: boolean) =>
  found > 0 || loading || !/\s/.test(query);

/** True when `@displayName` still appears as a standalone mention in `body`. */
export function bodyHasMention(body: string, displayName: string): boolean {
  const needle = `@${displayName}`;
  if (!displayName.trim()) return false;
  let from = 0;
  while (from <= body.length - needle.length) {
    const idx = body.indexOf(needle, from);
    if (idx < 0) return false;
    const prev = idx > 0 ? body[idx - 1] : '';
    const end = idx + needle.length;
    const next = end < body.length ? body[end] : '';
    const precededByWord = prev !== '' && WORD_CHAR_RE.test(prev);
    const followedByWord =
      next !== '' && WORD_CHAR_RE.test(next) && WORD_CHAR_RE.test(displayName[displayName.length - 1] ?? '');
    if (!precededByWord && !followedByWord) return true;
    from = idx + 1;
  }
  return false;
}

/** Deduplicated, sorted user IDs for picked mentions whose `@displayName` still appears in `body`. */
export function activeMentionIds(body: string, picked: readonly MentionPerson[]): string[] {
  const ids = new Set<string>();
  for (const person of picked) {
    if (bodyHasMention(body, person.displayName)) {
      ids.add(person.id);
    }
  }
  return [...ids].sort();
}
