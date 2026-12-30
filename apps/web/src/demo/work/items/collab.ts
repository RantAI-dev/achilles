import { jsonResponse, parseUuid, trimWhitespace } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { randomUuid } from '../../../lib/randomUuid';
import { notifyWorkCommented } from '../../workNotifications';
import type { Schema } from '../state';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  missing,
  openWork,
  parsePathId,
  requireItemEdit,
  requireItemRead,
  type WorkScope,
} from './access';
import {
  parseNewWorkComment,
  parseReplaceWatchers,
  readJsonBody,
} from './bodies';
import {
  appendComment,
  appendHistory,
  commentsOf,
  historyOf,
  lookupReceipt,
  pageSeqRows,
  parsePageQuery,
  readIdempotencyKey,
  replayResponse,
  storeReceipt,
} from './extras';
import { charCount } from './validation';
import { validateCommentMentions } from './mentions';
import { requestReadable } from '../delivery/requestState';

const APPROVAL_HISTORY_EVENTS = new Set([
  'approval_requested',
  'approval_decided',
  'approval_resubmitted',
]);

export function handleListComments(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const page = parsePageQuery(ctx);
  if (!page.ok) return page.response;
  const itemRes = requireItemRead(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const result = pageSeqRows(commentsOf(work.extras, itemId.id), page.cursor, page.limit);
  if (!result) return invalidField(ctx.requestId, 'cursor');
  return jsonResponse(result, 200, ctx.requestId);
}

export async function handleCreateComment(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseNewWorkComment(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;

  const input = parsed.value;
  const trimmedBody = trimWhitespace(input.body);
  const bodyLength = charCount(trimmedBody);
  if (bodyLength < 1 || bodyLength > 10_000) return invalidField(ctx.requestId, '/body');
  if (input.attachmentIds.length > 20) return invalidField(ctx.requestId, '/attachmentIds');

  const attachments: string[] = [];
  if (input.attachmentIds.length > 0) {
    // Check item read access and attachment ownership before receipt replay.
    const readRes = requireItemRead(work, itemId.id);
    if (!readRes.ok) return readRes.response;
    for (const raw of input.attachmentIds) {
      const id = parseUuid(raw);
      if (!id) return invalidField(ctx.requestId, '/attachmentIds');
      if (attachments.includes(id)) continue;
      const blob = ctx.store.chat.blobs.get(id);
      if (!blob || blob.orgId !== work.caller.orgId || blob.ownerUserId !== work.caller.userId) {
        return missing(ctx.requestId);
      }
      attachments.push(id);
    }
  }

  const route = `/work-items/${itemId.id}/comments`;
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') {
      if (!work.acl.item(itemId.id)) return missing(ctx.requestId);
      return replayResponse(existing.record, ctx.requestId);
    }
  }

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (row.isArchived) return conflict(ctx.requestId);

  let replyToId: string | null = null;
  if (input.replyToId !== null) {
    const id = parseUuid(input.replyToId);
    if (!id) return invalidField(ctx.requestId, '/replyToId');
    replyToId = id;
    const exists = commentsOf(work.extras, itemId.id).some((comment) => comment.data.id === replyToId);
    if (!exists) return missing(ctx.requestId);
  }
  for (const id of attachments) {
    const blob = ctx.store.chat.blobs.get(id);
    if (!blob || blob.status !== 'ready') return missing(ctx.requestId);
  }

  const mentionRes = validateCommentMentions(work, row, input.mentionIds);
  if (!mentionRes.ok) return mentionRes.response;

  const now = ctx.store.nowIso();
  const comment: Schema['WorkComment'] = {
    id: randomUuid(),
    itemId: itemId.id,
    actorId: work.caller.userId,
    replyToId,
    body: trimmedBody,
    attachmentIds: attachments,
    mentionIds: mentionRes.ids,
    createdAt: now,
    updatedAt: now,
  };
  appendComment(work.extras, comment);
  const commentSeq = commentsOf(work.extras, itemId.id).length;
  appendHistory(
    work.extras,
    itemId.id,
    {
      actorId: work.caller.userId,
      event: 'commented',
      version: row.version,
      reason: null,
      commentId: comment.id,
    },
    now,
  );
  ctx.store.audit(work.caller.orgId, 'work.item_commented', 'work_item', itemId.id, { commentId: comment.id });
  notifyWorkCommented(ctx.store, work.caller.orgId, work.caller.userId, row, comment, commentSeq);
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, input, 201, comment);
  }
  return jsonResponse(comment, 201, ctx.requestId);
}

function activeMember(work: WorkScope, userId: string): boolean {
  const membership = work.ctx.store.findMembership(work.caller.orgId, userId);
  if (!membership || membership.deactivatedAt !== null) return false;
  const user = work.ctx.store.users.get(userId);
  return user !== undefined && user.status === 'active';
}

export async function handleReplaceWatchers(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseReplaceWatchers(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  if (parsed.value.userIds.length > 200) return invalidField(ctx.requestId, '/userIds');

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const row = itemRes.item;
  if (work.caller.role === 'guest') return denied(ctx.requestId);
  if (row.isArchived) return conflict(ctx.requestId);

  const users: string[] = [];
  for (const raw of parsed.value.userIds) {
    const id = parseUuid(raw);
    if (!id) return invalidField(ctx.requestId, '/userIds');
    if (users.includes(id)) continue;
    if (!activeMember(work, id)) return invalidField(ctx.requestId, '/userIds');
    if (row.projectId) {
      const project = work.state.projects.get(row.projectId);
      if (
        project &&
        project.visibility === 'private' &&
        project.leadId !== id &&
        !project.memberIds.includes(id)
      ) {
        return conflict(ctx.requestId);
      }
    }
    users.push(id);
  }
  row.watcherIds = [...users].sort();
  ctx.store.audit(work.caller.orgId, 'work.item_watchers_changed', 'work_item', itemId.id, {
    count: users.length,
  });
  return jsonResponse({ itemId: itemId.id, userIds: row.watcherIds }, 200, ctx.requestId);
}

export function handleListHistory(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const page = parsePageQuery(ctx);
  if (!page.ok) return page.response;
  const itemRes = requireItemRead(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const rows = historyOf(work.extras, itemId.id).map((row) => {
    if (!APPROVAL_HISTORY_EVENTS.has(row.data.event) || row.data.reason === null) {
      return row;
    }
    const requestId = work.extras.historyRequestIds.get(row.data.id);
    if (requestId !== undefined && requestReadable(work, requestId)) return row;
    return { ...row, data: { ...row.data, reason: null } };
  });
  const result = pageSeqRows(rows, page.cursor, page.limit);
  if (!result) return invalidField(ctx.requestId, 'cursor');
  return jsonResponse(result, 200, ctx.requestId);
}
