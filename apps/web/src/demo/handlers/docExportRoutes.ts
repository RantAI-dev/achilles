// The demo door of the Markdown export (crates/achilles-server/src/docs/export.rs). The demo stores
// no document content, so the file is the empty document.

import { readDoc } from '../docCommentsAccess';
import type { RequestContext } from './auth';
import { contentDisposition } from './blobs';
import { openRequest } from './docCommentsRequest';

export function handleExportMarkdown(ctx: RequestContext): Response {
  const open = openRequest(ctx, 'assetId');
  if (!open.ok) return open.response;
  const [assetId] = open.ids;
  const { orgId, userId } = open.caller;
  const gate = readDoc(ctx.store, open.caller, assetId, 'viewer', ctx.requestId);
  if (!gate.ok) return gate.response;
  ctx.store.audit(orgId, 'docs.exported', 'asset', assetId, {}, userId);
  return new Response('', {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': contentDisposition(`${gate.asset.title}.md`),
      'Cache-Control': 'no-store',
      'X-Request-Id': ctx.requestId,
    },
  });
}
