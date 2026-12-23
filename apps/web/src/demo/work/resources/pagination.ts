import { errorResponse, fieldError } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { decodeQueryComponent } from '../items/extras';

export interface PageParams {
  limit: number;
  cursor: string | null;
}

export interface ParsedQuery {
  page: PageParams;
  filters: Array<[string, string]>;
}

function invalidQuery(requestId: string, field: string): Response {
  return errorResponse('invalid_request', requestId, {
    errors: [fieldError(field, 'invalid_value', 'Check the value of this field.')],
  });
}

function parseLimit(raw: string, requestId: string): number | Response {
  if (!/^\d+$/.test(raw)) return invalidQuery(requestId, 'limit');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > 4_294_967_295 || parsed === 0) {
    return invalidQuery(requestId, 'limit');
  }
  return Math.min(parsed, 100);
}

/**
 * Parses `limit`/`cursor` and optional filter keys, rejecting unknown keys and repeated
 * page keys as the server's `parse_filtered_query` does.
 */
export function parsePageQuery(
  ctx: RequestContext,
  allowedFilters: readonly string[] = [],
): { ok: true; query: ParsedQuery } | { ok: false; response: Response } {
  let limit: number | null = null;
  let cursor: string | null = null;
  const filters: Array<[string, string]> = [];
  const allowed = new Set(allowedFilters);
  const raw = ctx.rawQuery;
  if (raw) {
    for (const pair of raw.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const key = decodeQueryComponent(eq === -1 ? pair : pair.slice(0, eq));
      const value = decodeQueryComponent(eq === -1 ? '' : pair.slice(eq + 1));
      if (key === 'limit') {
        if (limit !== null) return { ok: false, response: invalidQuery(ctx.requestId, 'limit') };
        const parsed = parseLimit(value, ctx.requestId);
        if (parsed instanceof Response) return { ok: false, response: parsed };
        limit = parsed;
      } else if (key === 'cursor') {
        if (cursor !== null) return { ok: false, response: invalidQuery(ctx.requestId, 'cursor') };
        cursor = value;
      } else if (allowed.has(key)) {
        filters.push([key, value]);
      } else {
        return { ok: false, response: invalidQuery(ctx.requestId, key) };
      }
    }
  }
  return {
    ok: true,
    query: { page: { limit: limit ?? 50, cursor }, filters },
  };
}

export function encodeOffsetCursor(offset: number): string {
  const bytes = new TextEncoder().encode(`offset:${offset}`);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export function decodeOffsetCursor(raw: string): number | null {
  if (raw.length === 0 || raw.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(raw)) return null;
  const bytes = new Uint8Array(raw.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (!text.startsWith('offset:')) return null;
  const digits = text.slice('offset:'.length);
  if (!/^\d+$/.test(digits)) return null;
  const offset = Number(digits);
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : null;
}

export function encodeHexText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export function decodeHexText(raw: string): string | null {
  if (raw.length === 0 || raw.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(raw)) return null;
  const bytes = new Uint8Array(raw.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function paginateOffset<T>(
  rows: T[],
  page: PageParams,
  requestId: string,
): { ok: true; data: T[]; nextCursor: string | null } | { ok: false; response: Response } {
  const offset = page.cursor === null ? 0 : decodeOffsetCursor(page.cursor);
  if (offset === null) return { ok: false, response: invalidQuery(requestId, 'cursor') };
  const rest = rows.slice(offset);
  const data = rest.slice(0, page.limit);
  const hasMore = rest.length > page.limit;
  return {
    ok: true,
    data,
    nextCursor: hasMore && data.length > 0 ? encodeOffsetCursor(offset + data.length) : null,
  };
}
