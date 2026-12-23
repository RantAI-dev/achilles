import type { RequestContext } from './handlers/auth';
import { errorResponse, hasJsonContentType, isBodyTooLarge, readJsonObject } from './http';

/**
 * The server's `read_json` (crates/achilles-server/src/workspace/mod.rs): the handler calls it after
 * the path ids, and it reads the body (413) before it looks at the content type (415). Workspace
 * routes therefore carry no `'json'` mark, which would answer both before the handler runs.
 */
export async function readWorkspaceBody(
  ctx: RequestContext,
  limit?: number,
): Promise<{ ok: true; obj: Record<string, unknown> } | { ok: false; response: Response }> {
  if (isBodyTooLarge(ctx.init, limit)) return { ok: false, response: errorResponse('payload_too_large', ctx.requestId) };
  if (!hasJsonContentType(ctx.init)) return { ok: false, response: errorResponse('unsupported_media_type', ctx.requestId) };
  const obj = await readJsonObject(ctx.init.body);
  return obj ? { ok: true, obj } : { ok: false, response: errorResponse('invalid_request', ctx.requestId) };
}
