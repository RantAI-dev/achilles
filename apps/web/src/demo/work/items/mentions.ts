// Comment mention validation and candidate lookup (crates/achilles-tasks/src/items/mentions.rs).
import {
  errorResponse,
  fieldError,
  jsonResponse,
  parseUuid,
  trimWhitespace,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { Schema, WorkItem } from '../state';
import { decodeHexText, encodeHexText } from '../resources/pagination';
import {
  canUserReadItem,
  invalidField,
  openWork,
  parsePathId,
  requireItemRead,
  type WorkScope,
} from './access';
import { commentsOf, decodeQueryComponent } from './extras';
import { charCount } from './validation';

const INVALID_MENTIONS_MESSAGE =
  'Every mentioned user must be an active member who can read this work item.';

function invalidMentions(requestId: string): Response {
  return errorResponse('invalid_request', requestId, {
    errors: [fieldError('/mentionIds', 'invalid_value', INVALID_MENTIONS_MESSAGE)],
  });
}

function isGuestParticipant(work: WorkScope, item: WorkItem, userId: string): boolean {
  if (item.assigneeId !== null && item.assigneeId === userId) return true;
  if (item.reporterId === userId) return true;
  if (item.watcherIds.includes(userId)) return true;
  return commentsOf(work.extras, item.id).some((entry) => entry.data.actorId === userId);
}

function canMentionUser(work: WorkScope, item: WorkItem, targetUserId: string): boolean {
  if (work.caller.role === 'guest') {
    if (targetUserId === work.caller.userId) return false;
    if (!isGuestParticipant(work, item, targetUserId)) return false;
  }
  const membership = work.ctx.store.findMembership(work.caller.orgId, targetUserId);
  const user = work.ctx.store.users.get(targetUserId);
  if (!membership || membership.deactivatedAt !== null || !user || user.status !== 'active') {
    return false;
  }
  return canUserReadItem(
    work.ctx.store,
    work.state,
    work.caller.orgId,
    item,
    targetUserId,
    membership.role,
  );
}

/**
 * Parses, deduplicates (preserving first order), and validates comment `mentionIds`.
 * A guest can only mention people the candidate list would show to that guest, and every
 * refused id gives the exact same error whether or not the person exists.
 */
export function validateCommentMentions(
  work: WorkScope,
  item: WorkItem,
  rawIds: readonly string[],
): { ok: true; ids: string[] } | { ok: false; response: Response } {
  if (rawIds.length > 50) {
    return { ok: false, response: invalidField(work.ctx.requestId, '/mentionIds') };
  }
  const deduped: string[] = [];
  for (const raw of rawIds) {
    const id = parseUuid(raw);
    if (!id) return { ok: false, response: invalidMentions(work.ctx.requestId) };
    if (!deduped.includes(id)) deduped.push(id);
  }
  for (const userId of deduped) {
    if (!canMentionUser(work, item, userId)) {
      return { ok: false, response: invalidMentions(work.ctx.requestId) };
    }
  }
  return { ok: true, ids: deduped };
}

interface CandidateCursor {
  n: string;
  id: string;
}

function decodeCandidateCursor(raw: string): CandidateCursor | null {
  const text = decodeHexText(raw);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.n !== 'string' || typeof parsed.id !== 'string') return null;
    const id = parseUuid(parsed.id);
    if (!id) return null;
    return { n: parsed.n, id };
  } catch {
    return null;
  }
}

function encodeCandidateCursor(lowerName: string, id: string): string {
  return encodeHexText(JSON.stringify({ n: lowerName, id }));
}

function parseCandidatesQuery(
  ctx: RequestContext,
): { ok: true; q: string | null; limit: number; cursor: CandidateCursor | null } | { ok: false; response: Response } {
  let q: string | null = null;
  let hasQ = false;
  let limit = 50;
  let hasLimit = false;
  let cursorRaw: string | null = null;

  if (ctx.rawQuery) {
    for (const pair of ctx.rawQuery.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const key = decodeQueryComponent(eq === -1 ? pair : pair.slice(0, eq));
      const val = decodeQueryComponent(eq === -1 ? '' : pair.slice(eq + 1));
      if (key === 'q') {
        if (hasQ) return { ok: false, response: invalidField(ctx.requestId, 'q') };
        hasQ = true;
        const trimmed = trimWhitespace(val);
        if (charCount(trimmed) > 200) return { ok: false, response: invalidField(ctx.requestId, 'q') };
        q = trimmed === '' ? null : trimmed.toLowerCase();
      } else if (key === 'limit') {
        if (hasLimit) return { ok: false, response: invalidField(ctx.requestId, 'limit') };
        hasLimit = true;
        if (!/^[+-]?\d+$/.test(val)) return { ok: false, response: invalidField(ctx.requestId, 'limit') };
        const parsed = Number(val);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          return { ok: false, response: invalidField(ctx.requestId, 'limit') };
        }
        limit = Math.min(parsed, 100);
      } else if (key === 'cursor') {
        if (cursorRaw !== null) return { ok: false, response: invalidField(ctx.requestId, 'cursor') };
        cursorRaw = val;
      } else {
        return { ok: false, response: invalidField(ctx.requestId, key) };
      }
    }
  }

  let cursor: CandidateCursor | null = null;
  if (cursorRaw !== null) {
    cursor = decodeCandidateCursor(cursorRaw);
    if (!cursor) return { ok: false, response: invalidField(ctx.requestId, 'cursor') };
  }
  return { ok: true, q, limit, cursor };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function handleListMentionCandidates(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const query = parseCandidatesQuery(ctx);
  if (!query.ok) return query.response;

  const itemRes = requireItemRead(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const item = itemRes.item;

  const rows: Array<Schema['MentionCandidate'] & { lowerName: string }> = [];
  for (const membership of ctx.store.memberships) {
    if (membership.orgId !== work.caller.orgId) continue;
    if (membership.userId === work.caller.userId) continue;
    if (membership.deactivatedAt !== null) continue;
    const user = ctx.store.users.get(membership.userId);
    if (!user || user.status !== 'active') continue;
    if (!canUserReadItem(ctx.store, work.state, work.caller.orgId, item, user.id, membership.role)) {
      continue;
    }
    if (work.caller.role === 'guest' && !isGuestParticipant(work, item, user.id)) {
      continue;
    }
    const lowerName = user.displayName.toLowerCase();
    if (query.q !== null && !lowerName.includes(query.q)) continue;
    if (query.cursor !== null) {
      const cmp = compareText(lowerName, query.cursor.n);
      if (cmp < 0 || (cmp === 0 && compareText(user.id, query.cursor.id) <= 0)) continue;
    }
    rows.push({
      id: user.id,
      displayName: user.displayName,
      isGuest: membership.role === 'guest',
      lowerName,
    });
  }

  rows.sort((a, b) => compareText(a.lowerName, b.lowerName) || compareText(a.id, b.id));
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeCandidateCursor(page[page.length - 1]!.lowerName, page[page.length - 1]!.id)
      : null;

  return jsonResponse(
    {
      data: page.map(({ id, displayName, isGuest }) => ({ id, displayName, isGuest })),
      nextCursor,
    },
    200,
    ctx.requestId,
  );
}
