// What the comment handlers share, in the server's order: session, path ids, body shape, and the
// idempotency claim a create makes once its values are good.

import { stableJsonString } from '../chatStoreCards';
import type { CommentedKind } from '../docCommentsAccess';
import { slideThreadShape, type ThreadShape, threadShape } from '../docCommentsValues';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { DOCS_BODY_MAX_BYTES, errorResponse, fieldError, parseUuid } from '../http';
import type { IdempotencyScope } from '../idempotencyStore';
import { readWorkspaceBody } from '../workspaceBody';

/** What differs between the comment routes under `/v1/docs` and under `/v1/slides`. */
export interface CommentFamily {
  root: 'docs' | 'slides';
  kind: CommentedKind;
  threadShape: (obj: Record<string, unknown>) => ThreadShape | null;
  /** A Doc also takes mentions in its body, so it has the `document` candidate scope. */
  bodyMentions: boolean;
}

export const DOC_FAMILY: CommentFamily = { root: 'docs', kind: 'doc', threadShape, bodyMentions: true };
export const SLIDE_FAMILY: CommentFamily = { root: 'slides', kind: 'slide', threadShape: slideThreadShape, bodyMentions: false };

type Opened = { ok: true; caller: CallerContext; ids: string[] } | { ok: false; response: Response };

export function openRequest(ctx: RequestContext, ...params: ('assetId' | 'threadId' | 'commentId')[]): Opened {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth;
  const ids: string[] = [];
  for (const name of params) {
    const id = parseUuid(ctx.params[name] ?? '');
    if (id === null) {
      const errors = [fieldError(`/${name}`, 'invalid', 'Use a valid UUID.')];
      return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors }) };
    }
    ids.push(id);
  }
  return { ok: true, caller: auth.caller, ids };
}

export async function readShaped<T>(
  ctx: RequestContext,
  shape: (obj: Record<string, unknown>) => T | null,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const read = await readWorkspaceBody(ctx, DOCS_BODY_MAX_BYTES);
  if (!read.ok) return read;
  const value = shape(read.obj);
  return value === null
    ? { ok: false, response: errorResponse('invalid_request', ctx.requestId) }
    : { ok: true, value };
}

/** The first query value, percent-decoded with `+` as a space, as the server reads it. */
export function queryValue(ctx: RequestContext, name: string): string | null {
  return new URLSearchParams(ctx.rawQuery ?? '').get(name);
}

type Claim =
  | { kind: 'miss'; record: (resourceId: string) => void }
  | { kind: 'replay'; resourceId: string }
  | { kind: 'mismatch'; response: Response };

/** `record` is called only once the create has happened, so a refused attempt keeps its key free. */
export function claimKey(
  ctx: RequestContext,
  caller: CallerContext,
  scope: IdempotencyScope,
  key: string | null,
  request: unknown[],
): Claim {
  if (key === null) return { kind: 'miss', record: () => {} };
  const body = stableJsonString(request);
  const { orgId, userId } = caller;
  const hit = ctx.store.idempotency.lookup(orgId, userId, scope, key, body, ctx.store.nowMs());
  if (hit.kind === 'replay') return { kind: 'replay', resourceId: hit.resourceId };
  if (hit.kind === 'mismatch') {
    const message = 'Idempotency-Key was already used for a different request.';
    return { kind: 'mismatch', response: errorResponse('conflict', ctx.requestId, { message }) };
  }
  return {
    kind: 'miss',
    record: (resourceId) => ctx.store.idempotency.record(orgId, userId, scope, key, body, resourceId, ctx.store.nowMs()),
  };
}
