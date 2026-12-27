// The demo door of the thread and comment routes (crates/achilles-docs/src/comments/service.rs),
// of a Doc and of a deck: one set of handlers, told the family by the route.

import { randomUuid } from '../../lib/randomUuid';
import { canDeleteComment, canEditComment, canResolveThread, readDoc, toCommentResponse, toThreadResponse, writeDoc } from '../docCommentsAccess';
import { notifyComment, recountDeletedComments } from '../docCommentsNotifications';
import type { DocCommentRecord, DocThreadRecord } from '../docCommentsStore';
import {
  checkBody,
  checkMentionList,
  checkThreadValues,
  commentShape,
  mentionRefusal,
  resolveShape,
} from '../docCommentsValues';
import { errorResponse, type FieldError, fieldError, jsonResponse, noContentResponse } from '../http';
import {
  decodeWorkspaceCursor,
  encodeWorkspaceCursor,
  type KeyedRow,
  keysetPage,
  listScope,
  parseWorkspaceLimit,
} from '../workspaceLists';
import type { RequestContext } from './auth';
import {
  claimKey,
  type CommentFamily,
  DOC_FAMILY,
  openRequest,
  queryValue,
  readShaped,
  SLIDE_FAMILY,
} from './docCommentsRequest';
import { handleExportMarkdown } from './docExportRoutes';
import { handleListMentionCandidates, handleNotifyMentions } from './docMentionRoutes';
import { IDEMPOTENCY_KEY_MESSAGE, readOptionalIdempotencyKey } from './idempotencyKey';

const invalid = (ctx: RequestContext, errors: FieldError[]) =>
  errorResponse('invalid_request', ctx.requestId, { errors });
const notFound = (ctx: RequestContext) => errorResponse('not_found', ctx.requestId);
const denied = (ctx: RequestContext) => errorResponse('permission_denied', ctx.requestId);

/** The sort key of a row's place: its sequence, padded so text order is number order. */
const place = <T extends { seq: number; id: string }>(row: T): KeyedRow<T> => ({
  k: [String(row.seq).padStart(16, '0')],
  id: row.id,
  item: row,
});

/** One page from the cursor on, or the 400 of a cursor this list did not write. */
function cursorPage<T>(
  ctx: RequestContext,
  rows: KeyedRow<T>[],
  desc: boolean,
  scope: string,
  limit: number,
): { ok: true; data: T[]; nextCursor: string | null } | { ok: false; response: Response } {
  const raw = queryValue(ctx, 'cursor');
  const after = raw === null ? null : decodeWorkspaceCursor(raw, scope);
  if (raw !== null && after === null) {
    return { ok: false, response: invalid(ctx, [fieldError('cursor', 'invalid', 'Cursor is invalid.')]) };
  }
  const page = keysetPage(rows, desc, after, limit);
  const nextCursor = page.hasMore && page.last ? encodeWorkspaceCursor(scope, page.last) : null;
  return { ok: true, data: page.data, nextCursor };
}

/** The optional key, with its field error added when it is malformed. */
function idempotencyKey(ctx: RequestContext, errors: FieldError[]): string | null {
  const read = readOptionalIdempotencyKey(ctx.init.headers);
  if (read.status === 'invalid') errors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
  return read.status === 'valid' ? read.key : null;
}

function handleListThreads(ctx: RequestContext, family: CommentFamily): Response {
  const open = openRequest(ctx, 'assetId');
  if (!open.ok) return open.response;
  const [assetId] = open.ids;
  const status = queryValue(ctx, 'status') ?? 'open';
  if (status !== 'open' && status !== 'resolved' && status !== 'all') {
    return invalid(ctx, [fieldError('status', 'invalid', 'Status must be open, resolved or all.')]);
  }
  const limit = parseWorkspaceLimit(queryValue(ctx, 'limit') ?? undefined);
  if (!limit.ok) return invalid(ctx, [limit.error]);
  const gate = readDoc(ctx.store, open.caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const rows = [...ctx.store.docComments.threads.values()]
    .filter((t) => t.assetId === assetId && (status === 'all' || (t.resolvedAt !== null) === (status === 'resolved')))
    .map(place);
  const page = cursorPage(ctx, rows, true, listScope({ list: 'doc-threads', status }), limit.limit);
  if (!page.ok) return page.response;
  const data = page.data.map((t) => toThreadResponse(ctx.store, t, open.caller.userId, gate.role));
  return jsonResponse({ data, nextCursor: page.nextCursor }, 200, ctx.requestId);
}

async function handleCreateThread(ctx: RequestContext, family: CommentFamily): Promise<Response> {
  const open = openRequest(ctx, 'assetId');
  if (!open.ok) return open.response;
  const [assetId] = open.ids;
  const { caller } = open;
  const read = await readShaped(ctx, family.threadShape);
  if (!read.ok) return read.response;
  const gate = writeDoc(ctx.store, caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const shape = read.value;
  const errors: FieldError[] = [];
  const key = idempotencyKey(ctx, errors);
  checkThreadValues(shape, errors);
  const body = checkBody(shape.body, errors);
  const mentions = checkMentionList(shape.mentionUserIds, '/mentionUserIds', false, errors);
  if (errors.length > 0) return invalid(ctx, errors);
  const answer = (thread: DocThreadRecord) =>
    jsonResponse(toThreadResponse(ctx.store, thread, caller.userId, gate.role), 201, ctx.requestId);
  const { anchor } = shape;
  // Docs and decks share this scope, so one key used on both is a conflict.
  const request = anchor.kind === 'text'
    ? [anchor.start, anchor.end, anchor.generation, anchor.quotedText]
    : ['slide', anchor.pageId, anchor.elementId, anchor.quotedText];
  const claim = claimKey(ctx, caller, 'doc_comment_thread_create', key, [assetId, ...request, body, [...mentions].sort()]);
  if (claim.kind === 'mismatch') return claim.response;
  const store = ctx.store.docComments;
  if (claim.kind === 'replay') {
    const thread = store.threadOn(assetId, claim.resourceId);
    return thread ? answer(thread) : notFound(ctx);
  }
  const refusal = mentionRefusal(ctx.store, caller, gate.asset, 'commenter', mentions, '/mentionUserIds');
  if (refusal) return invalid(ctx, [refusal]);

  const now = ctx.store.nowIso();
  const at = { orgId: caller.orgId, assetId, createdAt: now, updatedAt: now };
  const root: DocCommentRecord = {
    ...at,
    id: randomUuid(),
    threadId: randomUuid(),
    authorId: caller.userId,
    body,
    mentionIds: mentions,
    editedAt: null,
    seq: ctx.store.nextSeq(),
  };
  const thread: DocThreadRecord = {
    ...at,
    id: root.threadId,
    anchor,
    createdBy: caller.userId,
    rootCommentId: root.id,
    resolvedAt: null,
    resolvedBy: null,
    seq: root.seq,
  };
  store.threads.set(thread.id, thread);
  store.comments.set(root.id, root);
  claim.record(thread.id);
  notifyComment(ctx.store, 'docs_comment_mention', root, caller.userId, mentions);
  ctx.store.docVersions.sockets.commentChanged(assetId, thread.id, 'created');
  return answer(thread);
}

function handleGetThread(ctx: RequestContext, family: CommentFamily): Response {
  const open = openRequest(ctx, 'assetId', 'threadId');
  if (!open.ok) return open.response;
  const [assetId, threadId] = open.ids;
  const gate = readDoc(ctx.store, open.caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const thread = ctx.store.docComments.threadOn(assetId, threadId);
  if (!thread) return notFound(ctx);
  return jsonResponse(toThreadResponse(ctx.store, thread, open.caller.userId, gate.role), 200, ctx.requestId);
}

async function handleResolveThread(ctx: RequestContext, family: CommentFamily): Promise<Response> {
  const open = openRequest(ctx, 'assetId', 'threadId');
  if (!open.ok) return open.response;
  const [assetId, threadId] = open.ids;
  const { userId } = open.caller;
  const read = await readShaped(ctx, resolveShape);
  if (!read.ok) return read.response;
  const gate = writeDoc(ctx.store, open.caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const thread = ctx.store.docComments.threadOn(assetId, threadId);
  if (!thread) return notFound(ctx);
  if (!canResolveThread(gate.role, thread, userId)) return denied(ctx);
  if ((thread.resolvedAt !== null) !== read.value.isResolved) {
    const now = ctx.store.nowIso();
    thread.resolvedAt = read.value.isResolved ? now : null;
    thread.resolvedBy = read.value.isResolved ? userId : null;
    thread.updatedAt = now;
    ctx.store.docVersions.sockets.commentChanged(assetId, thread.id, 'updated');
  }
  return jsonResponse(toThreadResponse(ctx.store, thread, userId, gate.role), 200, ctx.requestId);
}

function handleListComments(ctx: RequestContext, family: CommentFamily): Response {
  const open = openRequest(ctx, 'assetId', 'threadId');
  if (!open.ok) return open.response;
  const [assetId, threadId] = open.ids;
  const limit = parseWorkspaceLimit(queryValue(ctx, 'limit') ?? undefined);
  if (!limit.ok) return invalid(ctx, [limit.error]);
  const gate = readDoc(ctx.store, open.caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  if (!ctx.store.docComments.threadOn(assetId, threadId)) return notFound(ctx);
  const rows = ctx.store.docComments.commentsOf(threadId).map(place);
  const page = cursorPage(ctx, rows, false, listScope({ list: 'doc-comments', thread: threadId }), limit.limit);
  if (!page.ok) return page.response;
  const data = page.data.map((c) => toCommentResponse(ctx.store, c, open.caller.userId, gate.role));
  return jsonResponse({ data, nextCursor: page.nextCursor }, 200, ctx.requestId);
}

async function handleCreateComment(ctx: RequestContext, family: CommentFamily): Promise<Response> {
  const open = openRequest(ctx, 'assetId', 'threadId');
  if (!open.ok) return open.response;
  const [assetId, threadId] = open.ids;
  const { caller } = open;
  const read = await readShaped(ctx, commentShape);
  if (!read.ok) return read.response;
  const gate = writeDoc(ctx.store, caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const store = ctx.store.docComments;
  const thread = store.threadOn(assetId, threadId);
  if (!thread) return notFound(ctx);
  const errors: FieldError[] = [];
  const key = idempotencyKey(ctx, errors);
  const body = checkBody(read.value.body, errors);
  const mentions = checkMentionList(read.value.mentionUserIds, '/mentionUserIds', false, errors);
  if (errors.length > 0) return invalid(ctx, errors);
  const answer = (comment: DocCommentRecord) =>
    jsonResponse(toCommentResponse(ctx.store, comment, caller.userId, gate.role), 201, ctx.requestId);
  const claim = claimKey(ctx, caller, 'doc_comment_create', key, [assetId, threadId, body, [...mentions].sort()]);
  if (claim.kind === 'mismatch') return claim.response;
  if (claim.kind === 'replay') {
    const comment = store.commentOn(assetId, claim.resourceId);
    return comment ? answer(comment) : notFound(ctx);
  }
  const refusal = mentionRefusal(ctx.store, caller, gate.asset, 'commenter', mentions, '/mentionUserIds');
  if (refusal) return invalid(ctx, [refusal]);

  const before = new Set(store.commentsOf(threadId).flatMap((c) => [c.authorId, ...c.mentionIds]));
  const now = ctx.store.nowIso();
  const comment: DocCommentRecord = {
    id: randomUuid(),
    orgId: caller.orgId,
    assetId,
    threadId,
    authorId: caller.userId,
    body,
    mentionIds: mentions,
    editedAt: null,
    createdAt: now,
    updatedAt: now,
    seq: ctx.store.nextSeq(),
  };
  store.comments.set(comment.id, comment);
  // A reply reopens a resolved thread.
  Object.assign(thread, { resolvedAt: null, resolvedBy: null, updatedAt: now });
  claim.record(comment.id);
  // A mention wins over the reply notice.
  notifyComment(ctx.store, 'docs_comment_mention', comment, caller.userId, mentions);
  notifyComment(ctx.store, 'docs_comment_reply', comment, caller.userId, [...before].filter((id) => !mentions.includes(id)));
  ctx.store.docVersions.sockets.commentChanged(assetId, threadId, 'updated');
  return answer(comment);
}

function handleGetComment(ctx: RequestContext, family: CommentFamily): Response {
  const open = openRequest(ctx, 'assetId', 'commentId');
  if (!open.ok) return open.response;
  const [assetId, commentId] = open.ids;
  const gate = readDoc(ctx.store, open.caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const comment = ctx.store.docComments.commentOn(assetId, commentId);
  if (!comment) return notFound(ctx);
  return jsonResponse(toCommentResponse(ctx.store, comment, open.caller.userId, gate.role), 200, ctx.requestId);
}

async function handleEditComment(ctx: RequestContext, family: CommentFamily): Promise<Response> {
  const open = openRequest(ctx, 'assetId', 'commentId');
  if (!open.ok) return open.response;
  const [assetId, commentId] = open.ids;
  const { caller } = open;
  const read = await readShaped(ctx, commentShape);
  if (!read.ok) return read.response;
  const gate = writeDoc(ctx.store, caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const comment = ctx.store.docComments.commentOn(assetId, commentId);
  if (!comment) return notFound(ctx);
  if (!canEditComment(gate.role, comment, caller.userId)) return denied(ctx);
  const { mentionUserIds } = read.value;
  const errors: FieldError[] = [];
  const body = checkBody(read.value.body, errors);
  const mentions = mentionUserIds === null
    ? comment.mentionIds
    : checkMentionList(mentionUserIds, '/mentionUserIds', false, errors);
  if (errors.length > 0) return invalid(ctx, errors);
  // Only new names are judged: a stored mention of someone who lost access stays.
  const added = mentions.filter((id) => !comment.mentionIds.includes(id));
  const refusal = mentionRefusal(ctx.store, caller, gate.asset, 'commenter', added, '/mentionUserIds');
  if (refusal) return invalid(ctx, [refusal]);
  const now = ctx.store.nowIso();
  Object.assign(comment, { body, mentionIds: mentions, editedAt: now, updatedAt: now });
  notifyComment(ctx.store, 'docs_comment_mention', comment, caller.userId, added);
  ctx.store.docVersions.sockets.commentChanged(assetId, comment.threadId, 'updated');
  return jsonResponse(toCommentResponse(ctx.store, comment, caller.userId, gate.role), 200, ctx.requestId);
}

function handleDeleteComment(ctx: RequestContext, family: CommentFamily): Response {
  const open = openRequest(ctx, 'assetId', 'commentId');
  if (!open.ok) return open.response;
  const [assetId, commentId] = open.ids;
  const { orgId, userId } = open.caller;
  const gate = writeDoc(ctx.store, open.caller, assetId, 'commenter', ctx.requestId, family.kind);
  if (!gate.ok) return gate.response;
  const store = ctx.store.docComments;
  const comment = store.commentOn(assetId, commentId);
  const thread = comment && store.threads.get(comment.threadId);
  if (!comment || !thread) return notFound(ctx);
  if (!canDeleteComment(gate.role, comment, userId)) return denied(ctx);
  const { id: threadId, rootCommentId } = thread;
  let deleted = [commentId];
  if (rootCommentId === commentId) {
    deleted = store.dropThread(threadId);
    ctx.store.audit(orgId, 'docs.comment_thread_deleted', 'doc_comment_thread', threadId, {
      assetId, threadId, rootCommentId, authorId: comment.authorId,
    }, userId);
  } else {
    store.comments.delete(commentId);
    ctx.store.audit(orgId, 'docs.comment_deleted', 'doc_comment', commentId, {
      assetId, threadId, commentId, authorId: comment.authorId,
    }, userId);
  }
  recountDeletedComments(ctx.store, orgId, deleted);
  ctx.store.docVersions.sockets.commentChanged(assetId, threadId, rootCommentId === commentId ? 'deleted' : 'updated');
  return noContentResponse(ctx.requestId);
}

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;
type RouteRow = [string, boolean, Record<string, RouteHandler>];

function commentRoutes(family: CommentFamily): RouteRow[] {
  const on = (handle: (ctx: RequestContext, family: CommentFamily) => Response | Promise<Response>): RouteHandler =>
    (ctx) => handle(ctx, family);
  const base = `/v1/${family.root}/:assetId`;
  return [
    [`${base}/comment-threads`, true, { GET: on(handleListThreads), POST: on(handleCreateThread) }],
    [`${base}/comment-threads/:threadId`, true, { GET: on(handleGetThread), PATCH: on(handleResolveThread) }],
    [`${base}/comment-threads/:threadId/comments`, true, { GET: on(handleListComments), POST: on(handleCreateComment) }],
    [
      `${base}/comments/:commentId`,
      true,
      { GET: on(handleGetComment), PATCH: on(handleEditComment), DELETE: on(handleDeleteComment) },
    ],
    [`${base}/mention-candidates`, true, { GET: on(handleListMentionCandidates) }],
  ];
}

/** The rows `transport.ts` turns into routes, read with the workspace ones. */
export const DOC_COMMENT_ROUTE_SPECS: RouteRow[] = [
  ...commentRoutes(DOC_FAMILY),
  ['/v1/docs/:assetId/mentions', true, { POST: handleNotifyMentions }],
  ['/v1/docs/:assetId/markdown', true, { GET: handleExportMarkdown }],
  ...commentRoutes(SLIDE_FAMILY),
];
