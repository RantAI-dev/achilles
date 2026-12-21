import { type FieldError, fieldError, trimWhitespace } from './http';

// The server's `parse_limit`: 50 by default, capped per list, and a whole number of at least 1.
export const DEFAULT_WORKSPACE_LIMIT = 50;
export const MAX_WORKSPACE_LIMIT = 100;
export const MAX_GRANT_LIMIT = 200;

function parseLimitUpTo(raw: string | undefined, max: number): { ok: true; limit: number } | { ok: false; error: FieldError } {
  if (raw === undefined) return { ok: true, limit: DEFAULT_WORKSPACE_LIMIT };
  const text = trimWhitespace(raw);
  if (!/^\+?\d+$/.test(text) || Number(text) === 0) {
    return { ok: false, error: fieldError('/limit', 'invalid', 'Use a whole number of at least 1.') };
  }
  return { ok: true, limit: Math.min(Number(text), max) };
}

/** The limit of an asset or Space list page, or the field error for `/limit`. */
export function parseWorkspaceLimit(raw: string | undefined): { ok: true; limit: number } | { ok: false; error: FieldError } {
  return parseLimitUpTo(raw, MAX_WORKSPACE_LIMIT);
}

/** The limit of a grant list page (the server caps it at 200), or the field error for `/limit`. */
export function parseGrantLimit(raw: string | undefined): { ok: true; limit: number } | { ok: false; error: FieldError } {
  return parseLimitUpTo(raw, MAX_GRANT_LIMIT);
}

/** The limit of a share-link list page (the server caps it at 200), or the field error for `/limit`. */
export function parseShareLinkLimit(raw: string | undefined): { ok: true; limit: number } | { ok: false; error: FieldError } {
  return parseLimitUpTo(raw, MAX_GRANT_LIMIT);
}

/** The position of the last row of a page: its sort keys and its id. */
export interface Keyset {
  k: string[];
  id: string;
}

/** One listed row with the keys its sort orders it by. */
export interface KeyedRow<T> extends Keyset {
  item: T;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Orders two (keys, id) positions; `desc` flips the whole order, id tie-break included. */
export function comparePosition(a: Keyset, b: Keyset, desc: boolean): number {
  const length = Math.max(a.k.length, b.k.length);
  let order = 0;
  for (let i = 0; i < length && order === 0; i += 1) order = compareText(a.k[i] ?? '', b.k[i] ?? '');
  if (order === 0) order = compareText(a.id, b.id);
  return desc ? -order : order;
}

/**
 * One page of a keyset list: the rows after `after` in the sort order, at most `limit` of them. `hasMore`
 * says whether a row follows the page, so the caller writes `nextCursor` only then.
 */
export function keysetPage<T>(
  rows: KeyedRow<T>[],
  desc: boolean,
  after: Keyset | null,
  limit: number,
): { data: T[]; last: Keyset | null; hasMore: boolean } {
  const sorted = [...rows].sort((a, b) => comparePosition(a, b, desc));
  const remaining = after === null ? sorted : sorted.filter((row) => comparePosition(row, after, desc) > 0);
  const page = remaining.slice(0, limit);
  const last = page.length > 0 ? page[page.length - 1] : null;
  return {
    data: page.map((row) => row.item),
    last: last === null ? null : { k: last.k, id: last.id },
    hasMore: remaining.length > limit,
  };
}

interface CursorPayload {
  v: 1;
  /** The query the cursor was issued for: a cursor only continues the same list. */
  scope: string;
  k: string[];
  id: string;
}

function toBase64Url(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(raw: string): string | null {
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The list's scope: the filters and the sort, which a cursor must match exactly. */
export function listScope(parts: Record<string, string | null>): string {
  return JSON.stringify(parts);
}

export function encodeWorkspaceCursor(scope: string, at: Keyset): string {
  const payload: CursorPayload = { v: 1, scope, k: at.k, id: at.id };
  return toBase64Url(JSON.stringify(payload));
}

/** The position a cursor names, or null when it is malformed or was issued for another list. */
export function decodeWorkspaceCursor(raw: string, scope: string): Keyset | null {
  const text = fromBase64Url(raw);
  if (text === null) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const keys = Object.keys(payload);
  if (keys.length !== 4 || keys.some((key) => key !== 'v' && key !== 'scope' && key !== 'k' && key !== 'id')) {
    return null;
  }
  const p = payload as Partial<CursorPayload>;
  const keysOk = Array.isArray(p.k) && p.k.every((part) => typeof part === 'string');
  if (p.v !== 1 || p.scope !== scope || !keysOk || typeof p.id !== 'string') return null;
  return { k: p.k as string[], id: p.id };
}
