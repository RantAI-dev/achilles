import { errorResponse, trimWhitespace } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { randomUuid } from '../../../lib/randomUuid';
import type { Schema, WorkState } from '../state';

export type WorkComment = Schema['WorkComment'];
export type WorkHistoryEntry = Schema['WorkHistoryEntry'];
export type SavedWorkView = Omit<Schema['SavedWorkView'], 'filters' | 'groupBy'> & {
  filters: Record<string, unknown>;
  groupBy: string | null;
};

export interface SeqRow<T> {
  seq: number;
  data: T;
}

export interface ReceiptRecord {
  canonical: string;
  status: number;
  bodyJson: string;
}

export interface WorkExtras {
  receipts: Map<string, ReceiptRecord>;
  comments: Map<string, SeqRow<WorkComment>[]>;
  history: Map<string, SeqRow<WorkHistoryEntry>[]>;
  historyRequestIds: Map<string, string>;
  views: Map<string, SeqRow<SavedWorkView>>;
  seq: number;
}

const extrasByState = new WeakMap<WorkState, WorkExtras>();

export function getExtras(state: WorkState): WorkExtras {
  let extras = extrasByState.get(state);
  if (!extras) {
    extras = {
      receipts: new Map(),
      comments: new Map(),
      history: new Map(),
      historyRequestIds: new Map(),
      views: new Map(),
      seq: 0,
    };
    extrasByState.set(state, extras);
  }
  return extras;
}

export function nextSeq(extras: WorkExtras): number {
  extras.seq += 1;
  return extras.seq;
}

export function appendComment(extras: WorkExtras, comment: WorkComment): void {
  const rows = extras.comments.get(comment.itemId) ?? [];
  rows.push({ seq: nextSeq(extras), data: comment });
  extras.comments.set(comment.itemId, rows);
}

export function commentsOf(extras: WorkExtras, itemId: string): SeqRow<WorkComment>[] {
  return extras.comments.get(itemId) ?? [];
}

export function appendHistory(
  extras: WorkExtras,
  itemId: string,
  entry: Omit<WorkHistoryEntry, 'id' | 'itemId' | 'createdAt'>,
  createdAt: string,
  requestId?: string,
): string {
  const rows = extras.history.get(itemId) ?? [];
  const id = randomUuid();
  rows.push({
    seq: nextSeq(extras),
    data: {
      id,
      itemId,
      actorId: entry.actorId,
      event: entry.event,
      version: entry.version,
      reason: entry.reason ?? null,
      commentId: entry.commentId ?? null,
      createdAt,
    },
  });
  if (requestId !== undefined) extras.historyRequestIds.set(id, requestId);
  extras.history.set(itemId, rows);
  return id;
}

export function historyOf(extras: WorkExtras, itemId: string): SeqRow<WorkHistoryEntry>[] {
  return extras.history.get(itemId) ?? [];
}

/** Stable JSON: object keys sorted, arrays kept in order, undefined values omitted. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
}

function receiptMapKey(actorId: string, method: string, route: string, key: string): string {
  return `${actorId}\u0000${method.toUpperCase()}\u0000${route}\u0000${key}`;
}

export type ReceiptLookup = { kind: 'none' } | { kind: 'conflict' } | { kind: 'replay'; record: ReceiptRecord };

export function lookupReceipt(
  extras: WorkExtras,
  actorId: string,
  method: string,
  route: string,
  key: string,
  body: unknown,
): ReceiptLookup {
  const record = extras.receipts.get(receiptMapKey(actorId, method, route, key));
  if (!record) return { kind: 'none' };
  if (record.canonical !== canonicalJson(body)) return { kind: 'conflict' };
  return { kind: 'replay', record };
}

export function storeReceipt(
  extras: WorkExtras,
  actorId: string,
  method: string,
  route: string,
  key: string,
  body: unknown,
  status: number,
  responseBody: unknown,
): void {
  extras.receipts.set(receiptMapKey(actorId, method, route, key), {
    canonical: canonicalJson(body),
    status,
    bodyJson: JSON.stringify(responseBody),
  });
}

export function replayResponse(record: ReceiptRecord, requestId: string, statusOverride?: number): Response {
  return new Response(record.bodyJson, {
    status: statusOverride ?? record.status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId },
  });
}

export function readIdempotencyKey(
  ctx: RequestContext,
  required: boolean,
): { ok: true; key: string | null } | { ok: false; response: Response } {
  const raw = new Headers(ctx.init.headers).get('Idempotency-Key');
  if (raw === null) {
    if (required) {
      return {
        ok: false,
        response: errorResponse('invalid_request', ctx.requestId, {
          errors: [{ field: 'Idempotency-Key', code: 'required', message: 'Provide an Idempotency-Key header.' }],
        }),
      };
    }
    return { ok: true, key: null };
  }
  const bytes = new TextEncoder().encode(raw).length;
  if (trimWhitespace(raw).length === 0 || bytes > 128) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [
          {
            field: 'Idempotency-Key',
            code: 'invalid',
            message: 'Use an Idempotency-Key header of 1 to 128 bytes.',
          },
        ],
      }),
    };
  }
  return { ok: true, key: raw };
}

export function encodeOpaque(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeOpaque(raw: string): unknown | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

export function encodeSeqCursor(seq: number): string {
  return encodeOpaque({ s: seq });
}

export function decodeSeqCursor(raw: string): number | null {
  const value = decodeOpaque(raw);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const seq = (value as Record<string, unknown>).s;
  return typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : null;
}

export function decodeQueryComponent(raw: string): string {
  const spaced = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return raw;
  }
}

/** Parses the strict `limit`/`cursor` query of the paginated sub-resources. */
export function parsePageQuery(
  ctx: RequestContext,
): { ok: true; limit: number; cursor: string | null } | { ok: false; response: Response } {
  let limit: number | null = null;
  let cursor: string | null = null;
  const raw = ctx.rawQuery;
  if (raw) {
    for (const pair of raw.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const key = decodeQueryComponent(eq === -1 ? pair : pair.slice(0, eq));
      const value = decodeQueryComponent(eq === -1 ? '' : pair.slice(eq + 1));
      if (key === 'limit') {
        if (limit !== null) {
          return {
            ok: false,
            response: errorResponse('invalid_request', ctx.requestId, {
              errors: [{ field: 'limit', code: 'invalid_value', message: 'Check the value of this field.' }],
            }),
          };
        }
        if (!/^\d+$/.test(value)) {
          return {
            ok: false,
            response: errorResponse('invalid_request', ctx.requestId, {
              errors: [{ field: 'limit', code: 'invalid_value', message: 'Check the value of this field.' }],
            }),
          };
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed > 4_294_967_295) {
          return {
            ok: false,
            response: errorResponse('invalid_request', ctx.requestId, {
              errors: [{ field: 'limit', code: 'invalid_value', message: 'Check the value of this field.' }],
            }),
          };
        }
        if (parsed === 0) {
          return {
            ok: false,
            response: errorResponse('invalid_request', ctx.requestId, {
              errors: [{ field: 'limit', code: 'invalid_value', message: 'Check the value of this field.' }],
            }),
          };
        }
        limit = Math.min(parsed, 100);
      } else if (key === 'cursor') {
        if (cursor !== null) {
          return {
            ok: false,
            response: errorResponse('invalid_request', ctx.requestId, {
              errors: [{ field: 'cursor', code: 'invalid_value', message: 'Check the value of this field.' }],
            }),
          };
        }
        cursor = value;
      } else {
        return {
          ok: false,
          response: errorResponse('invalid_request', ctx.requestId, {
            errors: [{ field: key, code: 'invalid_value', message: 'Check the value of this field.' }],
          }),
        };
      }
    }
  }
  return { ok: true, limit: limit ?? 50, cursor };
}

export function parseExpectedVersionQuery(
  ctx: RequestContext,
  required: boolean,
): { ok: true; value: number | null } | { ok: false; response: Response } {
  let version: number | null = null;
  const raw = ctx.rawQuery;
  if (raw) {
    for (const pair of raw.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const key = decodeQueryComponent(eq === -1 ? pair : pair.slice(0, eq));
      const value = decodeQueryComponent(eq === -1 ? '' : pair.slice(eq + 1));
      if (key !== 'expectedVersion') {
        return {
          ok: false,
          response: errorResponse('invalid_request', ctx.requestId, {
            errors: [{ field: key, code: 'invalid_value', message: 'Check the value of this field.' }],
          }),
        };
      }
      if (version !== null) {
        return {
          ok: false,
          response: errorResponse('invalid_request', ctx.requestId, {
            errors: [{ field: 'expectedVersion', code: 'invalid_value', message: 'Check the value of this field.' }],
          }),
        };
      }
      if (!/^[+-]?\d+$/.test(value)) {
        return {
          ok: false,
          response: errorResponse('invalid_request', ctx.requestId, {
            errors: [{ field: 'expectedVersion', code: 'invalid_value', message: 'Check the value of this field.' }],
          }),
        };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return {
          ok: false,
          response: errorResponse('invalid_request', ctx.requestId, {
            errors: [{ field: 'expectedVersion', code: 'invalid_value', message: 'Check the value of this field.' }],
          }),
        };
      }
      version = parsed;
    }
  }
  if (required && version === null) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [{ field: 'expectedVersion', code: 'invalid_value', message: 'Check the value of this field.' }],
      }),
    };
  }
  return { ok: true, value: version };
}

export function pageSeqRows<T>(
  rows: SeqRow<T>[],
  cursor: string | null,
  limit: number,
): { data: T[]; nextCursor: string | null } | null {
  const after = cursor === null ? 0 : decodeSeqCursor(cursor);
  if (after === null) return null;
  const remaining = rows.filter((row) => row.seq > after);
  const page = remaining.slice(0, limit);
  const nextCursor = remaining.length > limit && page.length > 0 ? encodeSeqCursor(page[page.length - 1]!.seq) : null;
  return { data: page.map((row) => row.data), nextCursor };
}
