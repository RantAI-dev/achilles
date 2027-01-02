// `POST /v1/conversations/{conversationId}/docs` on the demo door: a document can no longer
// be made from a chat. The answers before the refusal stay in the server's order: no session
// is 401, a chat the caller cannot see is 404 and a guest in it is 403; only then is a member
// refused, before the body, the key or the chat's archived state are judged.
import { errorResponse, fieldError, parseUuid } from '../http';
import { type RequestContext, resolveCaller } from './auth';
import { requireConversationMember } from './chatShared';

export async function handleCreateChatDoc(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const conversationId = parseUuid(ctx.params.conversationId ?? '');
  if (!conversationId) {
    const errors = [fieldError('conversationId', 'invalid_format', 'Use a valid UUID.')];
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }
  const conv = requireConversationMember(ctx.store, conversationId, caller.orgId, caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (caller.role === 'guest') return errorResponse('permission_denied', ctx.requestId);
  return errorResponse('conflict', ctx.requestId, { message: 'A document cannot be created from a chat.' });
}
