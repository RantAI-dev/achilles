import { renderConversation } from '../chatStore';
import { clearCutsOnEnable } from '../chatHistoryVisibility';
import { collectUnknownFields, errorResponse, type FieldError, fieldError, jsonResponse, parseUuid } from '../http';
import { type RequestContext, resolveCaller } from './auth';
import { unwritableRefusal } from './chatArchive';
import { publishConversationEvent } from './chatEvents';
import { isPlainObject, parseChatJsonBody, requireConversationMember } from './chatShared';

const SETTINGS_FIELD = 'historyVisibleToNewMembers';
const SETTINGS_KEYS = new Set([SETTINGS_FIELD]);

/**
 * `PATCH /v1/conversations/{id}/settings` (W2-13). Checks run in the order of docs/chat.md: id, body,
 * membership, channel kind, group role, archive and dissolve, then the no-change short cut.
 */
export async function handleUpdateConversationSettings(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError(`/${SETTINGS_FIELD}`, 'invalid_type', 'Request body must be a JSON object.')],
    });
  }
  const shapeErrors: FieldError[] = collectUnknownFields(parsed.value, SETTINGS_KEYS);
  if (!(SETTINGS_FIELD in parsed.value)) {
    shapeErrors.push(fieldError(`/${SETTINGS_FIELD}`, 'required', 'historyVisibleToNewMembers is required.'));
  } else if (typeof parsed.value[SETTINGS_FIELD] !== 'boolean') {
    shapeErrors.push(fieldError(`/${SETTINGS_FIELD}`, 'invalid_type', 'historyVisibleToNewMembers must be a boolean.'));
  }
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }
  const nextValue = parsed.value[SETTINGS_FIELD] as boolean;

  const conv = requireConversationMember(ctx.store, convId, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (conv.kind !== 'channel') {
    return errorResponse('conflict', ctx.requestId, { message: 'Only channels have this setting.' });
  }

  const me = ctx.store.chat.findMember(conv, caller.orgId, caller.userId);
  if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;

  if (conv.historyVisibleToNewMembers !== nextValue) {
    const previous = conv.historyVisibleToNewMembers;
    conv.historyVisibleToNewMembers = nextValue;
    conv.updatedAt = ctx.store.nowIso();
    // Turning the setting on shows full history to everyone. Turning it off writes no roster row.
    if (nextValue) clearCutsOnEnable(conv);
    ctx.store.audit(caller.orgId, 'conversation.history_visibility_changed', 'conversation', conv.id, {
      conversationId: conv.id,
      from: previous,
      to: nextValue,
    });
    publishConversationEvent(ctx.store, conv, 'conversation.history_visibility_changed', {
      conversationId: conv.id,
      historyVisibleToNewMembers: nextValue,
      changedBy: caller.userId,
    });
  }

  const rendered = renderConversation(ctx.store, conv, caller.orgId, caller.userId);
  if (!rendered) return errorResponse('not_found', ctx.requestId);
  return jsonResponse(rendered, 200, ctx.requestId);
}
