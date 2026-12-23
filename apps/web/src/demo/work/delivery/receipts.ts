import { trimWhitespace } from '../../http';
import type { CallerContext, RequestContext } from '../../handlers/auth';
import { cloneJson, invalidField, stableStringify } from './validation';
import { deliveryExtras, type ReceiptRecord } from './models';
import type { DeliveryContext } from './access';

export type ReceiptLookup =
  | { kind: 'new' }
  | { kind: 'conflict' }
  | { kind: 'replay'; receipt: ReceiptRecord };

function receiptStoreKey(
  caller: CallerContext,
  method: string,
  route: string,
  key: string
): string {
  return `${caller.userId}\n${method.toUpperCase()} ${route}\n${key}`;
}

export function requireIdempotencyKey(
  ctx: RequestContext
): { ok: true; key: string } | { ok: false; response: Response } {
  const raw = new Headers(ctx.init.headers).get('Idempotency-Key');
  if (raw === null || trimWhitespace(raw) === '' || raw.length > 128) {
    return { ok: false, response: invalidField(ctx, 'Idempotency-Key') };
  }
  return { ok: true, key: raw };
}

export function lookupReceipt(
  d: DeliveryContext,
  method: string,
  route: string,
  key: string,
  body: unknown
): ReceiptLookup {
  const stored = deliveryExtras(d.state).receipts.get(
    receiptStoreKey(d.caller, method, route, key)
  );
  if (!stored) return { kind: 'new' };
  if (stored.body !== stableStringify(body)) return { kind: 'conflict' };
  return { kind: 'replay', receipt: stored };
}

export function saveReceipt(
  d: DeliveryContext,
  method: string,
  route: string,
  key: string,
  body: unknown,
  status: number,
  response: unknown
): void {
  deliveryExtras(d.state).receipts.set(receiptStoreKey(d.caller, method, route, key), {
    body: stableStringify(body),
    status,
    response: cloneJson(response),
  });
}
