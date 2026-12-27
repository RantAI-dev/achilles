// The demo door of the mention routes (crates/achilles-docs/src/comments/mentions.rs): the
// candidates a picker lists, and the notice of a mention made in the document body.

import { memberCaller, personHolds, readDoc, type RequiredRole, writeDoc } from '../docCommentsAccess';
import { notifyBodyMention } from '../docCommentsNotifications';
import { checkMentionList, guestVisibleIds, mentionRefusal, notifyShape } from '../docCommentsValues';
import { charLength, errorResponse, type FieldError, fieldError, hasControlChars, jsonResponse, noContentResponse } from '../http';
import { comparePosition, decodeWorkspaceCursor, encodeWorkspaceCursor } from '../workspaceLists';
import type { RequestContext } from './auth';
import { claimKey, type CommentFamily, openRequest, queryValue, readShaped } from './docCommentsRequest';
import { IDEMPOTENCY_KEY_MESSAGE, readOptionalIdempotencyKey } from './idempotencyKey';

const PAGE_SIZE = 10;
/** The most name matches one page asks the access question for. */
const ASK_LIMIT = 200;
const MAX_QUERY_CHARS = 200;
const CURSOR_SCOPE = 'doc-candidates';

export function handleListMentionCandidates(ctx: RequestContext, family: CommentFamily): Response {
  const open = openRequest(ctx, 'assetId');
  if (!open.ok) return open.response;
  const [assetId] = open.ids;
  const { caller } = open;
  const invalid = (errors: FieldError[]) => errorResponse('invalid_request', ctx.requestId, { errors });
  const scope = queryValue(ctx, 'scope') || 'comments';
  if (scope !== 'comments' && !(scope === 'document' && family.bodyMentions)) {
    const message = family.bodyMentions ? 'Scope must be comments or document.' : 'Scope must be comments.';
    return invalid([fieldError('scope', 'invalid', message)]);
  }
  const atLeast = scope === 'comments' ? 'commenter' : 'editor';
  const gate = readDoc(ctx.store, caller, assetId, atLeast, ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;

  const errors: FieldError[] = [];
  const q = queryValue(ctx, 'q') ?? '';
  if (charLength(q) > MAX_QUERY_CHARS || hasControlChars(q)) {
    errors.push(fieldError('q', 'invalid', 'Search query must be at most 200 non-control characters.'));
  }
  const raw = queryValue(ctx, 'cursor');
  const after = raw === null ? null : decodeWorkspaceCursor(raw, CURSOR_SCOPE);
  if (raw !== null && after === null) errors.push(fieldError('cursor', 'invalid', 'Cursor is invalid.'));
  if (errors.length > 0) return invalid(errors);

  const needle = q.toLowerCase();
  // A guest learns of no one beyond the owner and the authors, so their list starts from those.
  const known = caller.role === 'guest' ? guestVisibleIds(ctx.store.docComments, gate.asset) : null;
  const matches = ctx.store.memberships
    .filter((m) => m.orgId === caller.orgId && m.userId !== caller.userId && (known === null || known.has(m.userId)))
    .flatMap((m) => memberCaller(ctx.store, caller.orgId, m.userId) ?? [])
    .filter((person) => person.user.displayName.toLowerCase().includes(needle))
    .map((person) => ({ k: [person.user.displayName], id: person.userId, person }))
    .sort((a, b) => comparePosition(a, b, false))
    .filter((row) => after === null || comparePosition(row, after, false) > 0);

  const required: RequiredRole = scope === 'comments' ? 'commenter' : 'viewer';
  const data: { id: string; displayName: string; isGuest: boolean }[] = [];
  let asked = 0;
  while (asked < Math.min(matches.length, ASK_LIMIT) && data.length < PAGE_SIZE) {
    const { person } = matches[asked];
    asked += 1;
    if (personHolds(ctx.store, gate.asset, person.userId, required)) {
      data.push({ id: person.userId, displayName: person.user.displayName, isGuest: person.role === 'guest' });
    }
  }
  const more = data.length === PAGE_SIZE ? asked < matches.length : matches.length > ASK_LIMIT;
  const nextCursor = more ? encodeWorkspaceCursor(CURSOR_SCOPE, matches[asked - 1]) : null;
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

export async function handleNotifyMentions(ctx: RequestContext): Promise<Response> {
  const open = openRequest(ctx, 'assetId');
  if (!open.ok) return open.response;
  const [assetId] = open.ids;
  const { caller } = open;
  const read = await readShaped(ctx, notifyShape);
  if (!read.ok) return read.response;
  const gate = writeDoc(ctx.store, caller, assetId, 'editor', ctx.requestId);
  if (!gate.ok) return gate.response;
  const errors: FieldError[] = [];
  const key = readOptionalIdempotencyKey(ctx.init.headers);
  if (key.status === 'invalid') errors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
  const userIds = checkMentionList(read.value.userIds, '/userIds', true, errors);
  if (errors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors });
  const claim = claimKey(ctx, caller, 'doc_mention_notify', key.status === 'valid' ? key.key : null, [
    assetId, [...userIds].sort(),
  ]);
  if (claim.kind === 'mismatch') return claim.response;
  if (claim.kind === 'replay') return noContentResponse(ctx.requestId);
  const refusal = mentionRefusal(ctx.store, caller, gate.asset, 'viewer', userIds, '/userIds');
  if (refusal) return errorResponse('invalid_request', ctx.requestId, { errors: [refusal] });
  claim.record(assetId);
  notifyBodyMention(ctx.store, gate.asset, caller.userId, userIds);
  return noContentResponse(ctx.requestId);
}
