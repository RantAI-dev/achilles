import { jsonResponse } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { openWork, parsePathId, requireItemRead } from './access';
import { toDetail } from './projection';

export function handleGetWorkItem(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const itemRes = requireItemRead(opened.work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  return jsonResponse(toDetail(opened.work, itemRes.item), 200, ctx.requestId);
}
