import { visibleAttachmentBlob } from '../chatHistoryVisibility';
import { errorResponse, fieldError, parseUuid } from '../http';
import { type RequestContext, resolveCaller } from './auth';
import { issueDemoBlobDownload } from './blobs';
import { NIL_UUID, requireConversationMember } from './chatShared';

/** Route 11: `404` unless the blob is attached to a message the caller can see (W2-13). */
export function handleDownloadAttachment(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const convId = parseUuid(ctx.params.id ?? '');
  if (!convId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }
  const blobId = parseUuid(ctx.params.blobId ?? '');
  if (!blobId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('blobId', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const conv = requireConversationMember(ctx.store, convId, auth.caller.orgId, auth.caller.userId);
  if (!conv) return errorResponse('not_found', ctx.requestId);
  if (blobId === NIL_UUID) return errorResponse('not_found', ctx.requestId);

  const viewerRow = ctx.store.chat.findMember(conv, auth.caller.orgId, auth.caller.userId);
  const blob = viewerRow ? visibleAttachmentBlob(ctx.store, conv, viewerRow, blobId) : undefined;
  if (!blob) return errorResponse('not_found', ctx.requestId);

  return issueDemoBlobDownload(ctx, auth.caller.orgId, blob, auth.caller.userId);
}
