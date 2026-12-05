export interface PickedMention {
  userId: string;
  displayName: string;
}

/** Matches the server's per-message mention cap (route 8 returns `too_many` above this). */
export const MAX_MENTIONS_PER_MESSAGE = 50;

const WORD_CHAR = /[A-Za-z0-9_]/;

/**
 * True when `end` is the end of `text` or the character at `end` is not a letter, digit or
 * underscore, so `@Ann` does not match inside `@Annabelle`.
 */
function isMentionEndBoundary(text: string, end: number): boolean {
  return end === text.length || !WORD_CHAR.test(text[end] ?? '');
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * `text.includes(token)` but only where the token ends on a mention boundary.
 * `caseInsensitive` is for group `@handle` tokens: the server restricts handles
 * to lowercase ASCII, but an old message may carry `@Engineer`.
 */
export function includesMentionToken(text: string, token: string, caseInsensitive = false): boolean {
  // ASCII-only folding keeps every index of `haystack` on the same character of `text`;
  // `toLowerCase` would not ("İ" becomes two code units).
  const haystack = caseInsensitive ? asciiLower(text) : text;
  const needle = caseInsensitive ? asciiLower(token) : token;
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) return false;
    if (isMentionEndBoundary(text, idx + needle.length)) return true;
    pos = idx + 1;
  }
  return false;
}

export interface MentionRange {
  start: number;
  end: number;
  /** `null` represents an `@all` mention range, and also a group range (see `groupId`). */
  userId: string | null;
  /** Set on a `@handle` group range (W2-12). */
  groupId?: string;
}

/**
 * Keeps picked user ids whose `@displayName` still appears in `text`, in pick order and deduplicated.
 */
export function pruneMentions(text: string, picked: readonly PickedMention[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of picked) {
    if (seen.has(item.userId) || item.displayName.length === 0) continue;
    if (includesMentionToken(text, `@${item.displayName}`)) {
      seen.add(item.userId);
      out.push(item.userId);
    }
  }
  // Guard for the server's 50-mention limit: a send above it would fail on every retry.
  return out.slice(0, MAX_MENTIONS_PER_MESSAGE);
}

/**
 * Finds sorted, non-overlapping `@Display Name` and `@all` ranges in `body`, matching longest names
 * first, requiring the token to end on a word boundary, and ignoring names not listed in
 * `mentionUserIds`. Group `@handle` tokens match case-insensitively, so an old `@Engineer`
 * still resolves to the stored lowercase handle.
 */
export function mentionRanges(
  body: string,
  mentionUserIds: readonly string[],
  hasMentionAll: boolean,
  nameOf: (userId: string) => string | null,
  groups: ReadonlyArray<{ groupId: string; handle: string }> = []
): MentionRange[] {
  const candidates: Array<{
    token: string;
    userId: string | null;
    groupId?: string;
    caseInsensitive?: boolean;
  }> = [];
  const seenIds = new Set<string>();
  for (const userId of mentionUserIds) {
    if (seenIds.has(userId)) continue;
    seenIds.add(userId);
    const name = nameOf(userId);
    if (name !== null && name.length > 0) {
      candidates.push({ token: `@${name}`, userId });
    }
  }
  if (hasMentionAll) {
    candidates.push({ token: '@all', userId: null });
  }
  for (const group of groups) {
    if (group.handle.length > 0) {
      candidates.push({
        token: `@${group.handle}`,
        userId: null,
        groupId: group.groupId,
        caseInsensitive: true,
      });
    }
  }
  if (candidates.length === 0 || !body.includes('@')) {
    return [];
  }

  candidates.sort((a, b) => {
    if (a.token.length !== b.token.length) return b.token.length - a.token.length;
    if (a.userId !== null && b.userId === null) return -1;
    if (a.userId === null && b.userId !== null) return 1;
    return 0;
  });

  const ranges: MentionRange[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] !== '@') {
      i += 1;
      continue;
    }
    let matched: {
      token: string;
      userId: string | null;
      groupId?: string;
      caseInsensitive?: boolean;
    } | null = null;
    for (const cand of candidates) {
      const matchesAtI = cand.caseInsensitive
        ? body.slice(i, i + cand.token.length).toLowerCase() === cand.token.toLowerCase()
        : body.startsWith(cand.token, i);
      if (matchesAtI && isMentionEndBoundary(body, i + cand.token.length)) {
        matched = cand;
        break;
      }
    }
    if (matched) {
      ranges.push({
        start: i,
        end: i + matched.token.length,
        userId: matched.userId,
        ...(matched.groupId !== undefined ? { groupId: matched.groupId } : {}),
      });
      i += matched.token.length;
    } else {
      i += 1;
    }
  }
  return ranges;
}
