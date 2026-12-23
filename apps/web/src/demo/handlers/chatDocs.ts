// `POST /v1/conversations/{conversationId}/docs` on the demo door: an empty Doc the members of a
// chat can edit, in the server's order of answers (crates/achilles-server/src/docs/from_chat.rs).
import type { components } from '../../api/schema.gen';
import { randomUuid } from '../../lib/randomUuid';
import { docCardView } from '../cards/docCard';
import type { ConversationRecord } from '../chatStore';
import { errorResponse, type FieldError, fieldError, jsonResponse, parseUuid } from '../http';
import { postServerCard } from '../serverCard';
import type { DemoStore } from '../store';
import { toAssetResponse, viewedAsset } from '../workspaceAccess';
import type { AssetRecord } from '../workspaceStore';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { unwritableRefusal } from './chatArchive';
import { isActiveOrgMember, requireConversationMember } from './chatShared';
import { claimKey, readShaped } from './docCommentsRequest';
import { IDEMPOTENCY_KEY_MESSAGE, readOptionalIdempotencyKey } from './idempotencyKey';
import { newAsset, storageFull, validTitle } from './workspaceAssets';

type ChatDocResponse = components['schemas']['ChatDocResponse'];

/** The active people of the chat other than the caller: those its grant reaches, and those it does not. */
function memberCounts(store: DemoStore, conv: ConversationRecord, caller: CallerContext) {
  let membersWithAccess = 0;
  let membersWithoutAccess = 0;
  for (const m of conv.members) {
    if (m.orgId === caller.orgId && m.userId === caller.userId) continue;
    const role = isActiveOrgMember(store, m.orgId, m.userId);
    if (role === null) continue;
    if (m.orgId === caller.orgId && role !== 'guest') membersWithAccess += 1;
    else membersWithoutAccess += 1;
  }
  return { membersWithAccess, membersWithoutAccess };
}

function created(ctx: RequestContext, conv: ConversationRecord, caller: CallerContext, asset: AssetRecord): Response {
  const body: ChatDocResponse = {
    asset: toAssetResponse(ctx.store, asset, caller),
    ...memberCounts(ctx.store, conv, caller),
  };
  return jsonResponse(body, 201, ctx.requestId);
}

/** The Doc in the creator's My Drive with the chat's Editor grant, and the audit rows of both. */
function createChatDoc(ctx: RequestContext, caller: CallerContext, conv: ConversationRecord, title: string): AssetRecord {
  const asset = newAsset(ctx, caller, 'doc', title, null);
  ctx.store.workspace.assets.set(asset.id, asset);
  ctx.store.audit(caller.orgId, 'workspace.asset_created', 'asset', asset.id);
  const grant = {
    id: randomUuid(),
    orgId: caller.orgId,
    assetId: asset.id,
    subjectType: 'conversation' as const,
    subjectId: conv.id,
    role: 'editor' as const,
    grantedBy: caller.userId,
    createdAt: ctx.store.nowIso(),
    seq: ctx.store.nextSeq(),
  };
  ctx.store.workspace.grants.push(grant);
  ctx.store.audit(caller.orgId, 'workspace.asset_shared', 'asset', asset.id, {
    grantId: grant.id,
    subjectType: grant.subjectType,
    subjectId: grant.subjectId,
    role: grant.role,
  });
  return asset;
}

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

  const read = await readShaped(ctx, (obj) => (Object.keys(obj).every((k) => k === 'title') ? { title: obj.title } : null));
  if (!read.ok) return read.response;
  // The roster may have changed while the body was on its way.
  if (!requireConversationMember(ctx.store, conversationId, caller.orgId, caller.userId)) {
    return errorResponse('not_found', ctx.requestId);
  }
  const errors: FieldError[] = [];
  const title = typeof read.value.title === 'string' ? validTitle(read.value.title) : null;
  if (title === null) errors.push(fieldError('/title', 'invalid', 'Title must be between 1 and 255 characters.'));
  const key = readOptionalIdempotencyKey(ctx.init.headers);
  if (key.status === 'invalid') errors.push(fieldError('Idempotency-Key', 'invalid', IDEMPOTENCY_KEY_MESSAGE));
  if (title === null || errors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors });

  // Outsiders decide who is in a chat they host, so they would decide who here can edit the document.
  if (conv.orgId !== caller.orgId) {
    const message = 'Another organization hosts this chat. Create the document from a chat of your own.';
    return errorResponse('conflict', ctx.requestId, { message });
  }
  const claim = claimKey(ctx, caller, 'chat_doc_create', key.status === 'valid' ? key.key : null, [conv.id, title]);
  if (claim.kind === 'mismatch') return claim.response;
  // A replay answers before the archived check: the create it repeats had already committed.
  if (claim.kind === 'replay') {
    const asset = viewedAsset(ctx.store, caller, claim.resourceId);
    return asset ? created(ctx, conv, caller, asset) : errorResponse('not_found', ctx.requestId);
  }
  if (storageFull(ctx, caller.orgId)) return errorResponse('workspace_storage_limit_reached', ctx.requestId);
  const unwritable = unwritableRefusal(ctx, conv);
  if (unwritable) return unwritable;

  const asset = createChatDoc(ctx, caller, conv, title);
  postServerCard(ctx.store, conv, {
    orgId: caller.orgId,
    senderId: caller.userId,
    view: docCardView(asset.id, asset.title, ctx.store.users.get(caller.userId)?.displayName ?? 'Someone'),
    state: { assetId: asset.id },
  });
  claim.record(asset.id);
  return created(ctx, conv, caller, asset);
}
