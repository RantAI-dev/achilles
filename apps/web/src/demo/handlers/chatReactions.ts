import { isReactionEmoji } from '../../modules/chat/reactionSet';
import type { ConversationRecord, MessageRecord } from '../chatStore';
import { findVisibleMessage } from '../chatHistoryVisibility';
import { errorResponse, fieldError, jsonResponse, parseUuid } from '../http';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { publishMessageReacted, publishMessageUpdated } from './chatEvents';
import { unwritableRefusal } from './chatArchive';
import { isExtDmSendAllowed, requireConversationMember } from './chatShared';

function decodeEmojiSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function validateReactionRequest(ctx: RequestContext):
  | {
      ok: true;
      caller: CallerContext;
      conv: ConversationRecord;
      msg: MessageRecord;
      emoji: string;
    }
  | { ok: false; response: Response } {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return { ok: false, response: auth.response };
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
      }),
    };
  }

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return { ok: false, response: errorResponse('not_found', ctx.requestId) };

  const messageId = parseUuid(ctx.params.messageId ?? '');
  if (!messageId) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('messageId', 'invalid_format', 'Use a valid UUID.')],
      }),
    };
  }

  const msg = findVisibleMessage(ctx.store, conv, ctx.store.chat.findMember(conv, caller.orgId, caller.userId), messageId);
  if (!msg) return { ok: false, response: errorResponse('not_found', ctx.requestId) };

  if (conv.kind === 'ext_dm' && !isExtDmSendAllowed(ctx.store, conv, caller.orgId, caller.userId)) {
    return { ok: false, response: errorResponse('permission_denied', ctx.requestId) };
  }

  const emoji = decodeEmojiSegment(ctx.params.emoji ?? '');
  if (emoji === null || !isReactionEmoji(emoji)) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('emoji', 'invalid', 'Emoji is not in the allowed reaction set.')],
      }),
    };
  }
  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return { ok: false, response: unwritable };
  if (msg.kind === 'system') {
    return {
      ok: false,
      response: errorResponse('conflict', ctx.requestId, {
        message: 'System messages cannot be reacted to.',
      }),
    };
  }

  return { ok: true, caller, conv, msg, emoji };
}

export function handlePutReaction(ctx: RequestContext): Response {
  const checked = validateReactionRequest(ctx);
  if (!checked.ok) return checked.response;
  const { caller, conv, msg, emoji } = checked;

  const res = ctx.store.chat.extras.addReaction(msg.id, caller.userId, emoji);
  if (res.status === 'limit') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'A message may have at most 20 distinct reaction emoji.',
    });
  }

  if (res.status === 'added') {
    publishMessageUpdated(ctx.store, conv, ctx.store.chat.extras.toMessageResponse(msg));
    publishMessageReacted(ctx.store, conv, msg, caller.userId, emoji);
  }

  return jsonResponse({ messageId: msg.id, reactions: res.reactions, rev: res.rev }, 200, ctx.requestId);
}

export function handleDeleteReaction(ctx: RequestContext): Response {
  const checked = validateReactionRequest(ctx);
  if (!checked.ok) return checked.response;
  const { caller, conv, msg, emoji } = checked;

  const res = ctx.store.chat.extras.removeReaction(msg.id, caller.userId, emoji);
  if (res.status === 'removed') {
    publishMessageUpdated(ctx.store, conv, ctx.store.chat.extras.toMessageResponse(msg));
  }

  return jsonResponse({ messageId: msg.id, reactions: res.reactions, rev: res.rev }, 200, ctx.requestId);
}
