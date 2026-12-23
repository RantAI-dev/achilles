import { errorResponse, fieldError, jsonResponse } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { Access, WorkCtx } from './access';
import { getExtras } from './model';

const encoder = new TextEncoder();

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function receiptKey(actorId: string, route: string, key: string): string {
  return `${actorId}\u0000${route}\u0000${key}`;
}

/** Server `request_key(&HeaderMap)`: present, not blank, at most 128 UTF-8 bytes. */
export function requireIdempotencyKey(ctx: RequestContext): Access<string> {
  const raw = new Headers(ctx.init.headers).get('Idempotency-Key');
  if (raw === null || raw.trim() === '' || encoder.encode(raw).length > 128) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('Idempotency-Key', 'invalid', 'Provide an Idempotency-Key of 1 to 128 bytes.')],
      }),
    };
  }
  return { ok: true, value: raw };
}

export type ReceiptLookup<T = unknown> =
  | { status: 'miss' }
  | { status: 'conflict' }
  | { status: 'hit'; response: T };

export function peekReceipt<T = unknown>(
  wc: WorkCtx,
  route: string,
  rawBody: Record<string, unknown>,
  key: string,
): ReceiptLookup<T> {
  const extras = getExtras(wc.state);
  const record = extras.receipts.get(receiptKey(wc.caller.userId, route, key));
  if (!record) return { status: 'miss' };
  if (record.hash !== canonical(rawBody)) return { status: 'conflict' };
  return { status: 'hit', response: clone(record.response) as T };
}

export function replayReceipt(
  wc: WorkCtx,
  ctx: RequestContext,
  route: string,
  rawBody: Record<string, unknown>,
  key: string,
  successStatus: number,
): Response | null {
  const lookup = peekReceipt(wc, route, rawBody, key);
  if (lookup.status === 'miss') return null;
  if (lookup.status === 'conflict') return errorResponse('conflict', ctx.requestId);
  return jsonResponse(clone(lookup.response), successStatus, ctx.requestId);
}

export function saveReceipt(
  wc: WorkCtx,
  route: string,
  rawBody: Record<string, unknown>,
  key: string,
  response: unknown,
): void {
  const extras = getExtras(wc.state);
  extras.receipts.set(receiptKey(wc.caller.userId, route, key), {
    hash: canonical(rawBody),
    response: clone(response),
  });
}
