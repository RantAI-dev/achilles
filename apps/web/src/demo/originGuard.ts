// The demo's Origin rule for state-changing /v1 requests.
import { errorResponse } from './http';

const ALLOWED_ORIGINS = new Set([
  'http://web.allowed.test',
  'http://cors.allowed.test',
  'http://localhost:5173',
]);

export function checkDemoOrigin(headersInit: HeadersInit | undefined, method: string, requestId: string): Response | null {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
  const rawOrigin = new Headers(headersInit).get('origin');
  // In-process Door 1 calls carry no Origin header; only enforce when a caller explicitly supplies one.
  if (rawOrigin === null) return null;
  if (rawOrigin.includes(',')) {
    return errorResponse('permission_denied', requestId, { message: 'The request origin is not allowed.' });
  }
  const lower = rawOrigin.trim().toLowerCase();
  const pageOrigin =
    typeof globalThis.location?.origin === 'string' && globalThis.location.origin !== 'null'
      ? globalThis.location.origin.toLowerCase()
      : null;
  if (lower === '' || lower === 'null' || (!ALLOWED_ORIGINS.has(lower) && lower !== pageOrigin)) {
    return errorResponse('permission_denied', requestId, { message: 'The request origin is not allowed.' });
  }
  return null;
}
