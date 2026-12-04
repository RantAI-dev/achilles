import type { MentionRange, PickedMention } from './pr3aTypes';

const BOUNDARY_BEFORE = /[\s(\['"“]/;
const BOUNDARY_AFTER = /[\s.,;:!?)\]}'"”]/;

function isTokenBoundaryBefore(text: string, index: number): boolean {
  return index === 0 || BOUNDARY_BEFORE.test(text[index - 1] ?? '');
}

function isTokenBoundaryAfter(text: string, endIndex: number): boolean {
  return endIndex === text.length || BOUNDARY_AFTER.test(text[endIndex] ?? '');
}

function hasMentionToken(text: string, token: string): boolean {
  let pos = 0;
  while (pos <= text.length - token.length) {
    const idx = text.indexOf(token, pos);
    if (idx === -1) return false;
    if (isTokenBoundaryBefore(text, idx) && isTokenBoundaryAfter(text, idx + token.length)) {
      return true;
    }
    pos = idx + 1;
  }
  return false;
}

/**
 * Keeps picked userIds whose `@displayName` still appears in `text`, in pick order and deduplicated.
 */
export function pruneMentions(text: string, picked: readonly PickedMention[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const entry of picked) {
    if (seen.has(entry.userId) || !entry.displayName) continue;
    if (hasMentionToken(text, `@${entry.displayName}`)) {
      seen.add(entry.userId);
      kept.push(entry.userId);
    }
  }
  return kept;
}

/** Returns true when `@all` appears as a mention token in `text`. */
export function hasMentionAllInText(text: string): boolean {
  return hasMentionToken(text, '@all');
}

/**
 * Finds sorted, non-overlapping mention ranges for listed userIds (longest name first) and `@all`.
 */
export function mentionRanges(
  body: string,
  mentionUserIds: readonly string[],
  hasMentionAll: boolean,
  nameOf: (userId: string) => string | null
): MentionRange[] {
  const targets: Array<{ token: string; userId: string | null }> = [];
  const seenIds = new Set<string>();

  for (const id of mentionUserIds) {
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const name = nameOf(id);
    if (name) {
      targets.push({ token: `@${name}`, userId: id });
    }
  }

  if (hasMentionAll) {
    targets.push({ token: '@all', userId: null });
  }

  if (targets.length === 0 || !body.includes('@')) {
    return [];
  }

  // Match longer names before shared prefixes (e.g. `@Alex Morgan` before `@Alex`).
  targets.sort((a, b) => b.token.length - a.token.length);

  const ranges: MentionRange[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const atIndex = body.indexOf('@', cursor);
    if (atIndex === -1) break;

    if (!isTokenBoundaryBefore(body, atIndex)) {
      cursor = atIndex + 1;
      continue;
    }

    let matched: { token: string; userId: string | null } | null = null;
    for (const target of targets) {
      if (
        body.startsWith(target.token, atIndex) &&
        isTokenBoundaryAfter(body, atIndex + target.token.length)
      ) {
        matched = target;
        break;
      }
    }

    if (matched) {
      const end = atIndex + matched.token.length;
      ranges.push({ start: atIndex, end, userId: matched.userId });
      cursor = end;
    } else {
      cursor = atIndex + 1;
    }
  }

  return ranges;
}
