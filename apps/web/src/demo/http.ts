import { ERROR_CODES, type ErrorCode } from '../api/error-codes.gen';
import type { components } from '../api/schema.gen';
import { hasDuplicateTopLevelKey } from './jsonKeys';
import { randomUuid } from '../lib/randomUuid';

export type FieldError = components['schemas']['FieldError'];

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const UUID_HYPHENATED_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SIMPLE_RE = /^[0-9a-f]{32}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const WHOLE_INT_RE = /^[+-]?\d+$/;
const BASE64URL_22_RE = /^[A-Za-z0-9_-]{22}$/;
// Exactly the Unicode White_Space set, which Rust's `str::trim` strips: JS `.trim()` also strips
// U+FEFF (Rust keeps it) and misses U+0085 (Rust strips it).
const UNICODE_WHITE_SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const LEADING_WHITE_SPACE_RE = new RegExp(`^[${UNICODE_WHITE_SPACE}]+`, 'u');
const TRAILING_WHITE_SPACE_RE = new RegExp(`[${UNICODE_WHITE_SPACE}]+$`, 'u');
// Rust's `char::is_whitespace` is the same White_Space set (`achilles_auth::email::is_valid`).
const WHITESPACE_RE = new RegExp(`[${UNICODE_WHITE_SPACE}]`, 'u');

export const SESSION_COOKIE = 'achilles_session';
export const SESSION_TTL_SECONDS = 604800;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const MAX_EMAIL_BYTES = 254;

const utf8Encoder = new TextEncoder();

export function resolveRequestId(headersInit: HeadersInit | undefined): string {
  const candidate = new Headers(headersInit).get('X-Request-Id');
  if (candidate !== null && REQUEST_ID_RE.test(candidate)) {
    return candidate;
  }
  return randomUuid();
}

export function escapeJsonPointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Trims exactly the characters Rust's `str::trim` strips (the Unicode White_Space set). */
export function trimWhitespace(raw: string): string {
  return raw.replace(LEADING_WHITE_SPACE_RE, '').replace(TRAILING_WHITE_SPACE_RE, '');
}

export function fieldError(field: string, code: string, message: string): FieldError {
  return { field, code, message };
}

export function jsonResponse(
  body: unknown,
  status: number,
  requestId: string,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
      ...extraHeaders,
    },
  });
}

export function noContentResponse(requestId: string, extraHeaders?: Record<string, string>): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'X-Request-Id': requestId,
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  code: ErrorCode,
  requestId: string,
  options?: { errors?: FieldError[]; allow?: readonly string[]; message?: string; retryAfter?: number }
): Response {
  const spec = ERROR_CODES[code];
  const headers: Record<string, string> = {};
  if (spec.status === 401) {
    headers['WWW-Authenticate'] = 'Bearer';
  }
  if (options?.allow) {
    headers.Allow = options.allow.join(', ');
  }
  if (options?.retryAfter !== undefined) {
    headers['Retry-After'] = String(options.retryAfter);
  }
  const error: Record<string, unknown> = {
    code,
    message: options?.message ?? spec.message,
    requestId,
  };
  if (code === 'invalid_request' && options?.errors && options.errors.length > 0) {
    error.errors = options.errors;
  }
  return jsonResponse({ error }, spec.status, requestId, headers);
}

/** The server's body limit on `/v1/auth/*` and the org routes (`crates/achilles-server/src/org/mod.rs`). */
export const MAX_BODY_BYTES = 16 * 1024;

/** The server's body limit on the docs comment and mention routes (`body_limit.rs`). */
export const DOCS_BODY_MAX_BYTES = 32 * 1024;

/**
 * What axum's `Json` extractor answers before a handler runs: 415 when a body is not JSON by its
 * content type (checked before the body is read, so an empty body with the wrong type is still
 * 415), then 413 when it is over the limit. Null when the body may go on.
 */
export function rejectBody(init: RequestInit, requestId: string): Response | null {
  if (!hasJsonContentType(init)) return errorResponse('unsupported_media_type', requestId);
  return isBodyTooLarge(init) ? errorResponse('payload_too_large', requestId) : null;
}

export function hasJsonContentType(init: RequestInit): boolean {
  const contentType = new Headers(init.headers).get('content-type') ?? '';
  const mime = contentType.split(';')[0].trim().toLowerCase();
  return mime === 'application/json' || (mime.startsWith('application/') && mime.endsWith('+json'));
}

export function isBodyTooLarge(init: RequestInit, limit = MAX_BODY_BYTES): boolean {
  const body = init.body;
  return typeof body === 'string' && new TextEncoder().encode(body).length > limit;
}

export async function readJsonObject(
  body: RequestInit['body'] | undefined
): Promise<Record<string, unknown> | null> {
  if (body === undefined || body === null) return null;
  const text = typeof body === 'string' ? body : await new Response(body).text();
  if (text.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    if (hasDuplicateTopLevelKey(text)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function collectUnknownFields(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>
): FieldError[] {
  const errors: FieldError[] = [];
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      errors.push(fieldError(`/${escapeJsonPointer(key)}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  return errors;
}

/**
 * Parses a path id in every spelling `Uuid::parse_str` accepts (`teams/validate.rs:33`), normalized to
 * the lower-case hyphenated form: 32 hex digits, or the hyphenated form bare, braced or after a
 * case-insensitive `urn:uuid:`. Braces and the urn prefix never wrap the 32-digit form (uuid
 * `parser.rs` `try_parse`).
 */
export function parseUuid(raw: string): string | null {
  if (raw.length === 32) {
    if (!UUID_SIMPLE_RE.test(raw)) return null;
    return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`.toLowerCase();
  }
  let hyphenated = raw;
  if (raw.length === 38 && raw.startsWith('{') && raw.endsWith('}')) {
    hyphenated = raw.slice(1, -1);
  } else if (raw.length === 45 && raw.slice(0, 9).toLowerCase() === 'urn:uuid:') {
    hyphenated = raw.slice(9);
  }
  return hyphenated.length === 36 && UUID_HYPHENATED_RE.test(hyphenated) ? hyphenated.toLowerCase() : null;
}

export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR_RE.test(value);
}

export function charLength(value: string): number {
  return [...value].length;
}

export function normalizeEmail(raw: string): string {
  return trimWhitespace(raw).normalize('NFKC').toLowerCase();
}

export function isValidEmail(normalized: string): boolean {
  if (utf8Encoder.encode(normalized).length > MAX_EMAIL_BYTES) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(normalized) || WHITESPACE_RE.test(normalized)) {
    return false;
  }
  const at = normalized.indexOf('@');
  if (at <= 0 || at === normalized.length - 1) {
    return false;
  }
  return normalized.indexOf('@', at + 1) === -1;
}

export function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function encodeCursor(id: string): string {
  const hex = id.replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytesToBase64Url(bytes);
}

export function decodeCursor(raw: string): string | null {
  if (!BASE64URL_22_RE.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '==';
    const binary = atob(padded);
    if (binary.length !== 16) return null;
    const hexParts: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      hexParts.push(binary.charCodeAt(i).toString(16).padStart(2, '0'));
    }
    const hex = hexParts.join('');
    const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    return encodeCursor(uuid) === raw ? uuid : null;
  } catch {
    return null;
  }
}

export interface RawQueryMap {
  values: Map<string, string>;
  invalidKeys: Set<string>;
}

export function parseRawQuery(rawQuery: string | undefined): RawQueryMap {
  const values = new Map<string, string>();
  const invalidKeys = new Set<string>();
  if (!rawQuery) return { values, invalidKeys };

  for (const segment of rawQuery.split('&')) {
    if (segment === '') continue;
    const eq = segment.indexOf('=');
    const rawKey = eq === -1 ? segment : segment.slice(0, eq);
    const rawVal = eq === -1 ? '' : segment.slice(eq + 1);
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      continue;
    }
    try {
      const val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      invalidKeys.delete(key);
      values.set(key, val);
    } catch {
      invalidKeys.add(key);
      values.set(key, rawVal);
    }
  }
  return { values, invalidKeys };
}

export interface PageRequest {
  limit: number;
  after: string | null;
}

export function parsePageQuery(
  query: RawQueryMap,
  options?: { strictDecodeKeys?: readonly string[] }
): { ok: true; page: PageRequest } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const strict = new Set(options?.strictDecodeKeys ?? []);

  let limit = DEFAULT_LIMIT;
  if (query.invalidKeys.has('limit') && strict.has('limit')) {
    errors.push(fieldError('limit', 'invalid', 'Use a valid query value.'));
  } else if (query.values.has('limit')) {
    const raw = trimWhitespace(query.values.get('limit') ?? '');
    if (!WHOLE_INT_RE.test(raw) || raw.startsWith('-')) {
      errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
    } else {
      const parsed = Number(raw);
      if (parsed === 0) {
        errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
      } else {
        limit = Number.isSafeInteger(parsed) ? Math.min(parsed, MAX_LIMIT) : MAX_LIMIT;
      }
    }
  }

  let after: string | null = null;
  if (query.invalidKeys.has('cursor') && strict.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use a valid query value.'));
  } else if (query.values.has('cursor')) {
    const raw = query.values.get('cursor') ?? '';
    const decoded = decodeCursor(raw);
    if (!decoded) {
      errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
    } else {
      after = decoded;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, page: { limit, after } };
}

export function paginate<T>(
  items: readonly T[],
  getId: (item: T) => string,
  page: PageRequest
): { data: T[]; nextCursor: string | null } {
  const sorted = [...items].sort((a, b) => {
    const idA = getId(a);
    const idB = getId(b);
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
  const filtered = page.after ? sorted.filter((item) => getId(item) > page.after!) : sorted;
  const hasMore = filtered.length > page.limit;
  const data = hasMore ? filtered.slice(0, page.limit) : filtered;
  const nextCursor = hasMore && data.length > 0 ? encodeCursor(getId(data[data.length - 1])) : null;
  return { data, nextCursor };
}

export function getSessionCookie(headersInit: HeadersInit | undefined): { present: boolean; value: string } {
  const headers = new Headers(headersInit);
  const rawCookie = headers.get('cookie');
  if (!rawCookie) return { present: false, value: '' };

  for (const part of rawCookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name === SESSION_COOKIE) {
      return { present: true, value: part.slice(eq + 1).trim() };
    }
  }
  return { present: false, value: '' };
}

export function buildSessionSetCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}; Secure`;
}

export function buildClearSessionSetCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`;
}
