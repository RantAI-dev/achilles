// Archive state of a group chat (W2-10, docs/chat.md "W2-10 additions"): the archive and unarchive
// routes, the orphaned rule, the refusal every content writer shares, and the automatic archive when
// the last member leaves. The server's rules live in crates/achilles-message/src/service/archive.rs.
import { callConversationClosed } from '../callsLifecycle';
import { type ConversationRecord, isEligibleGroupMember } from '../chatStore';
import {
  collectUnknownFields,
  errorResponse,
  fieldError,
  noContentResponse,
  parseUuid,
} from '../http';
import type { DemoStore } from '../store';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { publishConversationEvent } from './chatEvents';
import { isPlainObject, NIL_UUID, parseChatJsonBody } from './chatShared';

const NO_BODY_KEYS: ReadonlySet<string> = new Set<string>();

/**
 * The refusal every content writer shares. A dissolved group answers `404` (it no longer exists for
 * anyone, docs/chat.md "W2-11 additions"); an archived one answers `409 conversation_archived`. Null when
 * the group is writable. Writers call it after their membership check, as the server's `ensure_writable`.
 */
export function unwritableRefusal(ctx: RequestContext, conv: ConversationRecord): Response | null {
  if (conv.dissolvedAt !== null) return errorResponse('not_found', ctx.requestId);
  if (conv.archivedAt !== null) return errorResponse('conversation_archived', ctx.requestId);
  return null;
}

/** Whether at least one roster member may hold owner or admin. A channel without one is orphaned. */
export function hasEligibleMember(store: DemoStore, conv: ConversationRecord): boolean {
  return conv.members.some((m) => isEligibleGroupMember(store, conv, m));
}

/**
 * The last member out archives the group as the system: `archivedBy` stays null and no event is sent,
 * because nobody is left to receive one. A group archived by hand keeps its `archivedBy`.
 */
export function archiveWhenRosterEmpty(store: DemoStore, conv: ConversationRecord): void {
  if (conv.members.length > 0 || conv.archivedAt !== null || conv.orgId === null) return;
  const now = store.nowIso();
  conv.archivedAt = now;
  conv.archivedBy = null;
  conv.archivedOrder = store.chat.nextOrder();
  conv.updatedAt = now;
  store.audit(conv.orgId, 'conversation.archived', 'conversation', conv.id);
}

export function isOrgAdmin(caller: CallerContext): boolean {
  return caller.role === 'owner' || caller.role === 'admin';
}

/** The archive bodies take no fields: an empty body and `{}` are the same, any key is a 400. */
export async function parseNoFieldsBody(
  init: RequestInit,
  requestId: string
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const body = init.body;
  if (body === undefined || body === null || (typeof body === 'string' && body === '')) {
    return { ok: true };
  }
  const parsed = await parseChatJsonBody(init, requestId);
  if (!parsed.ok) return { ok: false, response: parsed.response };
  if (!isPlainObject(parsed.value)) {
    return {
      ok: false,
      response: errorResponse('invalid_request', requestId, { message: 'The request body is not valid.' }),
    };
  }
  const errors = collectUnknownFields(parsed.value, NO_BODY_KEYS);
  if (errors.length > 0) {
    return { ok: false, response: errorResponse('invalid_request', requestId, { errors }) };
  }
  return { ok: true };
}

async function handleSetArchived(ctx: RequestContext, archive: boolean): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }
  const body = await parseNoFieldsBody(ctx.init, ctx.requestId);
  if (!body.ok) return body.response;

  if (convId === NIL_UUID) return errorResponse('not_found', ctx.requestId);
  const conv = ctx.store.chat.conversations.get(convId);
  if (!conv) return errorResponse('not_found', ctx.requestId);

  // An org admin reaches a channel of their own org without being on its roster; anyone else is 404.
  const member = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  // A dissolved group is out of reach for org admins too, so the bypass stops at dissolve (decision 5).
  const orgAdminOfChannel =
    isOrgAdmin(caller) && conv.kind === 'channel' && conv.orgId === caller.orgId && conv.dissolvedAt === null;
  if (!member && !orgAdminOfChannel) return errorResponse('not_found', ctx.requestId);

  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, { message: 'Only channels can be archived.' });
  }
  const ownerOrAdmin = member?.role === 'owner' || member?.role === 'admin';
  if (!ownerOrAdmin && !orgAdminOfChannel) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const isArchived = conv.archivedAt !== null;
  if (isArchived === archive) return noContentResponse(ctx.requestId);
  if (!archive && !hasEligibleMember(ctx.store, conv)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'No eligible member is left in this group, so it cannot be unarchived.',
    });
  }

  const now = ctx.store.nowIso();
  conv.updatedAt = now;
  if (archive) {
    conv.archivedAt = now;
    conv.archivedBy = caller.userId;
    conv.archivedOrder = ctx.store.chat.nextOrder();
    ctx.store.audit(caller.orgId, 'conversation.archived', 'conversation', conv.id);
    callConversationClosed(ctx.store, conv, 'archived');
    publishConversationEvent(ctx.store, conv, 'conversation.archived', {
      conversationId: conv.id,
      archivedAt: now,
      archivedBy: caller.userId,
    });
  } else {
    conv.archivedAt = null;
    conv.archivedBy = null;
    conv.archivedOrder = null;
    ctx.store.audit(caller.orgId, 'conversation.unarchived', 'conversation', conv.id);
    publishConversationEvent(ctx.store, conv, 'conversation.unarchived', {
      conversationId: conv.id,
      unarchivedBy: caller.userId,
    });
  }
  return noContentResponse(ctx.requestId);
}

export function handleArchiveConversation(ctx: RequestContext): Promise<Response> {
  return handleSetArchived(ctx, true);
}

export function handleUnarchiveConversation(ctx: RequestContext): Promise<Response> {
  return handleSetArchived(ctx, false);
}
