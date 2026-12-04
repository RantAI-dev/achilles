export interface PickedMention {
  userId: string;
  displayName: string;
}

export interface MentionRange {
  start: number;
  end: number;
  /** `null` represents an `@all` mention range. */
  userId: string | null;
}

/**
 * Keeps picked user ids whose `@displayName` still appears in `text`, in pick order and deduplicated.
 */
export function pruneMentions(text: string, picked: readonly PickedMention[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of picked) {
    if (seen.has(item.userId) || item.displayName.length === 0) continue;
    if (text.includes(`@${item.displayName}`)) {
      seen.add(item.userId);
      out.push(item.userId);
    }
  }
  return out;
}

/**
 * Finds sorted, non-overlapping `@Display Name` and `@all` ranges in `body`, matching longest names
 * first and ignoring names not listed in `mentionUserIds`.
 */
export function mentionRanges(
  body: string,
  mentionUserIds: readonly string[],
  hasMentionAll: boolean,
  nameOf: (userId: string) => string | null
): MentionRange[] {
  const candidates: Array<{ token: string; userId: string | null }> = [];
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
    let matched: { token: string; userId: string | null } | null = null;
    for (const cand of candidates) {
      if (body.startsWith(cand.token, i)) {
        matched = cand;
        break;
      }
    }
    if (matched) {
      ranges.push({ start: i, end: i + matched.token.length, userId: matched.userId });
      i += matched.token.length;
    } else {
      i += 1;
    }
  }
  return ranges;
}
