import { errorResponse, generateToken, getSessionCookie, jsonResponse } from '../http';
import { type RequestContext, resolveCaller } from './auth';

function extractOrigin(headersInit: HeadersInit | undefined): { valid: boolean; value: string | null } {
  const raw = new Headers(headersInit).get('origin');
  if (raw === null) return { valid: true, value: null };
  if (raw.includes(',')) return { valid: false, value: null };
  const lower = raw.trim().toLowerCase();
  if (lower === '' || lower === 'null') return { valid: false, value: null };
  return { valid: true, value: lower };
}

export function issueWsTicket(ctx: RequestContext, assetId: string | null): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const origin = extractOrigin(ctx.init.headers);
  if (!origin.valid) {
    return errorResponse('permission_denied', ctx.requestId, {
      message: 'The request origin is not allowed.',
    });
  }

  const cookie = getSessionCookie(ctx.init.headers);
  const sessionToken = cookie.present ? cookie.value : null;
  const sessionKey = sessionToken ? `cookie:${sessionToken}` : `browser:${auth.caller.userId}`;
  const ticket = generateToken();
  const record = ctx.store.chat.issueWsTicket({
    token: ticket,
    userId: auth.caller.userId,
    orgId: auth.caller.orgId,
    assetId,
    sessionKey,
    sessionToken,
    browserEpoch: sessionToken === null ? ctx.browserSession.epoch : null,
    origin: origin.value,
  });

  return jsonResponse(
    {
      ticket: record.token,
      expiresAt: new Date(record.expiresAtMs).toISOString(),
    },
    201,
    ctx.requestId,
    { 'Cache-Control': 'no-store' }
  );
}

export function handleWsTicket(ctx: RequestContext): Response {
  return issueWsTicket(ctx, null);
}
