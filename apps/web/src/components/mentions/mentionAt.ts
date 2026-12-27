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

function matchMentions<T extends MentionPerson>(
  body: string,
  picked: readonly T[],
  requireLeadingBoundary: boolean,
): T[] {
  if (!body || picked.length === 0 || !body.includes('@')) return [];
  const sortedNames = [
    ...new Set(picked.map((person) => person.displayName).filter((name) => name.trim().length > 0)),
  ].sort((a, b) => b.length - a.length);
  if (sortedNames.length === 0) return [];

  const matchedNames = new Set<string>();
  let cursor = 0;
  while (cursor < body.length) {
    const at = body.indexOf('@', cursor);
    if (at < 0) break;
    const prev = at > 0 ? body[at - 1] : '';
    if (requireLeadingBoundary && prev !== '' && WORD_CHAR_RE.test(prev)) {
      cursor = at + 1;
      continue;
    }
    let matched: string | null = null;
    for (const name of sortedNames) {
      const end = at + 1 + name.length;
      if (end > body.length || !body.startsWith(name, at + 1)) continue;
      const next = end < body.length ? body[end] : '';
      const followedByWord =
        next !== '' && WORD_CHAR_RE.test(next) && WORD_CHAR_RE.test(name[name.length - 1] ?? '');
      if (followedByWord) continue;
      matched = name;
      break;
    }
    if (matched !== null) {
      matchedNames.add(matched);
      cursor = at + 1 + matched.length;
    } else {
      cursor = at + 1;
    }
  }
  if (matchedNames.size === 0) return [];
  return picked.filter((person) => matchedNames.has(person.displayName));
}

/**
 * Returns the subset of `picked` whose `@displayName` appears as a standalone mention in `body`,
 * matching the longest display names first on non-overlapping spans (so `@Alex Chen` never also
 * matches a removed `@Alex`). Two people with the exact same `displayName` both stay.
 */
export function activeMentions<T extends MentionPerson>(body: string, picked: readonly T[]): T[] {
  return matchMentions(body, picked, true);
}

/**
 * Draft pruning while the user edits: drops picked people whose `@displayName` is no longer in
 * `body` (matching longest names first on non-overlapping spans), while allowing a transiently
 * adjacent character before `@` (e.g. typing `@Jor` right before `@Chris Walker`).
 */
export function pruneMentions<T extends MentionPerson>(body: string, picked: readonly T[]): T[] {
  return matchMentions(body, picked, false);
}

/** True when `@displayName` still appears as a standalone mention in `body`. */
export function bodyHasMention(body: string, displayName: string): boolean {
  return activeMentions(body, [{ id: '', displayName }]).length > 0;
}

/** Deduplicated, sorted user IDs for picked mentions whose `@displayName` still appears in `body`. */
export function activeMentionIds(body: string, picked: readonly MentionPerson[]): string[] {
  const ids = new Set<string>();
  for (const person of activeMentions(body, picked)) {
    ids.add(person.id);
  }
  return [...ids].sort();
}
