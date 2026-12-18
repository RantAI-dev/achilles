import type { ErrorCode } from '../../../api/error-codes.gen';
import type { components } from '../../../api/schema.gen';
import {
  errorResponse,
  escapeJsonPointer,
  fieldError,
  hasControlChars,
  jsonResponse,
  noContentResponse,
  parseUuid,
  readJsonObject,
  trimWhitespace,
  charLength,
  type FieldError,
} from '../../http';
import type { CallerContext, RequestContext } from '../../handlers/auth';
import type { DemoStore } from '../../store';
import { workContext, type Schema, type WorkState } from '../state';

export type SchemaOf<N extends keyof components['schemas']> = components['schemas'][N];
export type WorkAcl = {
  admin: boolean;
  guest: boolean;
  leads: (id?: string | null) => boolean;
  project: (id: string, manage?: boolean) => boolean;
  product: (id: string, manage?: boolean) => boolean;
  item: (id: string) => boolean;
};

export interface PersistedParticipant {
  id: string;
  userId: string;
  roleLabel: string;
}

export interface PersistedLink {
  id: string;
  kind: 'project' | 'product';
  contextId: string;
  teamId: string;
  responsibility: string;
  contactId: string;
  participants: PersistedParticipant[];
  version: number;
}

export interface PersistedContributor {
  id: string;
  kind: 'project' | 'product';
  contextId: string;
  userId: string;
  roleLabel: string;
  version: number;
}

export interface StoredReceipt {
  hash: string;
  response: unknown;
}

export interface WorkExtras {
  links: Map<string, PersistedLink>;
  contributors: Map<string, PersistedContributor>;
  settings: Map<string, SchemaOf<'TeamSettings'>>;
  pins: Set<string>;
  receipts: Map<string, StoredReceipt>;
}

const extrasByState = new WeakMap<WorkState, WorkExtras>();

export function getExtras(state: WorkState): WorkExtras {
  let extra = extrasByState.get(state);
  if (!extra) {
    extra = {
      links: new Map(),
      contributors: new Map(),
      settings: new Map(),
      pins: new Set(),
      receipts: new Map(),
    };
    extrasByState.set(state, extra);
  }
  return extra;
}

export const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export interface Fail {
  ok: false;
  code: ErrorCode;
  message?: string;
  errors?: FieldError[];
}

export type Res<T> = { ok: true; value: T } | Fail;

export function ok<T>(value: T): Res<T> {
  return { ok: true, value };
}

export function fail(
  code: ErrorCode,
  opts?: { message?: string; errors?: FieldError[] }
): Fail {
  const out: Fail = { ok: false, code };
  if (opts?.message !== undefined) out.message = opts.message;
  if (opts?.errors !== undefined && opts.errors.length > 0) out.errors = opts.errors;
  return out;
}

export function invalid(errors: FieldError[]): Fail {
  return fail('invalid_request', { errors });
}

export function invalidField(field: string, code = 'invalid', message = 'Check the value of this field.'): Fail {
  return invalid([fieldError(field, code, message)]);
}

export function sendFail(ctx: RequestContext, result: Fail): Response {
  const opts: { errors?: FieldError[]; message?: string } = {};
  if (result.errors !== undefined) opts.errors = result.errors;
  if (result.message !== undefined) opts.message = result.message;
  return errorResponse(result.code, ctx.requestId, opts);
}

export function respond<T>(ctx: RequestContext, result: Res<T>, status = 200): Response {
  if (!result.ok) return sendFail(ctx, result);
  return jsonResponse(result.value, status, ctx.requestId);
}

export function respondNoContent(ctx: RequestContext, result: Res<void>): Response {
  if (!result.ok) return sendFail(ctx, result);
  return noContentResponse(ctx.requestId);
}

export interface WorkRequestAuth {
  ok: true;
  caller: CallerContext;
  state: WorkState;
  acl: WorkAcl;
  store: DemoStore;
}

export function openWork(
  ctx: RequestContext
): WorkRequestAuth | { ok: false; response: Response } {
  const auth = workContext(ctx);
  if (!auth.ok) return auth;
  return {
    ok: true,
    caller: auth.caller,
    state: auth.state,
    acl: auth.acl as WorkAcl,
    store: ctx.store,
  };
}

export async function readObject(ctx: RequestContext): Promise<Res<Record<string, unknown>>> {
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) return fail('invalid_request');
  return ok(obj);
}

let lastUuidMs = 0;
let lastUuidSeq = 0;

/** UUIDv7 with a per-process monotonic counter, matching the server's new row ids. */
export function uuidv7(): string {
  const now = Math.max(Date.now(), lastUuidMs);
  if (now === lastUuidMs) {
    lastUuidSeq += 1;
  } else {
    lastUuidMs = now;
    lastUuidSeq = 0;
  }
  if (lastUuidSeq > 0xfff) {
    lastUuidMs += 1;
    lastUuidSeq = 0;
  }
  const ts = lastUuidMs;
  const bytes = new Uint8Array(16);
  let value = ts;
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = value % 256;
    value = Math.floor(value / 256);
  }
  const random = new Uint8Array(8);
  const source = globalThis.crypto as Crypto | undefined;
  if (source?.getRandomValues) source.getRandomValues(random);
  else {
    for (let i = 0; i < random.length; i += 1) random[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = 0x70 | ((lastUuidSeq >> 8) & 0x0f);
  bytes[7] = lastUuidSeq & 0xff;
  for (let i = 8; i < 16; i += 1) bytes[i] = random[i - 8];
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function contextKey(kind: 'project' | 'product', id: string): string {
  return `${kind}:${id}`;
}

export function linkMapKey(kind: 'project' | 'product', id: string, teamId: string): string {
  return `${contextKey(kind, id)}:${teamId}`;
}

export function contributorMapKey(kind: 'project' | 'product', id: string, userId: string): string {
  return `${contextKey(kind, id)}:${userId}`;
}

export function parseUuidField(
  raw: string,
  field: string
): Res<string> {
  const parsed = parseUuid(raw);
  if (!parsed) return invalidField(field, 'invalid', 'Use a valid UUID.');
  return ok(parsed);
}

export function validateText(
  raw: string,
  maxLen: number,
  field: string
): Res<string> {
  const trimmed = trimWhitespace(raw);
  if (
    trimmed.length === 0 ||
    charLength(trimmed) > maxLen ||
    hasControlChars(trimmed)
  ) {
    return invalidField(field);
  }
  return ok(trimmed);
}

export function validateExpectedVersion(raw: unknown, field: string): Res<number> {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    return invalidField(field);
  }
  return ok(raw);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj).sort()) out[key] = canonicalize(obj[key]);
    return out;
  }
  return value;
}

export function readIdempotencyKey(ctx: RequestContext): Res<string> {
  const raw = new Headers(ctx.init.headers).get('idempotency-key');
  if (raw === null || raw.trim().length === 0 || raw.length > 128) {
    return invalidField('Idempotency-Key');
  }
  return ok(raw);
}

function receiptMapKey(actorId: string, route: string, key: string): string {
  return `${actorId}\u0000${route}\u0000${key}`;
}

export function replayReceipt<T>(
  state: WorkState,
  actorId: string,
  route: string,
  key: string,
  body: unknown
): { status: 'missing' } | { status: 'match'; value: T } | { status: 'conflict' } {
  const record = getExtras(state).receipts.get(receiptMapKey(actorId, route, key));
  if (!record) return { status: 'missing' };
  if (record.hash !== canonicalJson(body)) return { status: 'conflict' };
  return { status: 'match', value: record.response as T };
}

export function saveReceipt(
  state: WorkState,
  actorId: string,
  route: string,
  key: string,
  body: unknown,
  response: unknown
): void {
  const cloned = JSON.parse(JSON.stringify(response)) as unknown;
  getExtras(state).receipts.set(receiptMapKey(actorId, route, key), {
    hash: canonicalJson(body),
    response: cloned,
  });
}

export function unknownFields(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  errors: FieldError[],
  prefix = ''
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(
        fieldError(
          `${prefix}/${escapeJsonPointer(key)}`,
          'unknown_field',
          `Unknown field "${key}".`
        )
      );
    }
  }
}

function decodeQueryPart(raw: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const source = encoder.encode(raw);
  for (let i = 0; i < source.length; i += 1) {
    const b = source[i];
    if (b === 0x2b) {
      bytes.push(0x20);
    } else if (b === 0x25 && i + 2 < source.length) {
      const hex = String.fromCharCode(source[i + 1], source[i + 2]);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
      } else {
        bytes.push(b);
      }
    } else {
      bytes.push(b);
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return raw;
  }
}

function queryPairs(rawQuery: string | undefined): [string, string][] {
  if (!rawQuery) return [];
  const out: [string, string][] = [];
  for (const segment of rawQuery.split('&')) {
    if (segment === '') continue;
    const eq = segment.indexOf('=');
    const rawKey = eq === -1 ? segment : segment.slice(0, eq);
    const rawValue = eq === -1 ? '' : segment.slice(eq + 1);
    out.push([decodeQueryPart(rawKey), decodeQueryPart(rawValue)]);
  }
  return out;
}

function parseU32(raw: string): number | null {
  if (!/^\+?\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > 4_294_967_295) return null;
  return parsed;
}

function parseI64(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  try {
    const value = BigInt(raw);
    if (value < -(2n ** 63n) || value > 2n ** 63n - 1n) return null;
    return Number(value);
  } catch {
    return null;
  }
}

export interface PageQueryParsed {
  limit?: number;
  cursor?: string;
}

export type PageQueryStyle = 'pagination' | 'page' | 'roster';

export function parsePageParams(
  ctx: RequestContext,
  style: PageQueryStyle
): Res<PageQueryParsed & { source?: string }> {
  const pairs = queryPairs(ctx.rawQuery);
  const out: PageQueryParsed & { source?: string } = {};
  if (style === 'pagination') {
    for (const [key] of pairs) {
      if (key !== 'limit' && key !== 'cursor') return invalidField('query');
    }
    for (const [key, value] of pairs) {
      if (key === 'limit') {
        const limit = parseU32(value);
        if (limit === null) return invalidField('limit');
        out.limit = limit;
      } else {
        out.cursor = value;
      }
    }
    return ok(out);
  }
  const seen = new Set<string>();
  for (const [key, value] of pairs) {
    if (style === 'roster') {
      if (key !== 'source' && key !== 'limit' && key !== 'cursor') {
        return invalidField(key);
      }
    } else if (key !== 'limit' && key !== 'cursor') {
      return invalidField(key);
    }
    if (seen.has(key)) return invalidField(key);
    seen.add(key);
    if (key === 'limit') {
      const limit = parseU32(value);
      if (limit === null) return invalidField('limit');
      out.limit = limit;
    } else if (key === 'cursor') {
      out.cursor = value;
    } else {
      out.source = value;
    }
  }
  return ok(out);
}

export function pageBounds(params: PageQueryParsed): Res<{ cursor: string; limit: number }> {
  let limit = params.limit ?? 50;
  if (limit > 100) limit = 100;
  if (limit === 0) return invalidField('limit');
  let cursor = NIL_UUID;
  if (params.cursor !== undefined) {
    const parsed = parseUuid(params.cursor);
    if (!parsed) return invalidField('cursor');
    cursor = parsed;
  }
  return ok({ cursor, limit });
}

export interface WorkTeamsQueryParsed {
  mine?: boolean;
  projectId?: string;
  productId?: string;
  q?: string;
  limit?: number;
  cursor?: string;
}

export function parseWorkTeamsQuery(ctx: RequestContext): Res<WorkTeamsQueryParsed> {
  const out: WorkTeamsQueryParsed = {};
  const seen = new Set<string>();
  for (const [key, value] of queryPairs(ctx.rawQuery)) {
    if (!['mine', 'projectId', 'productId', 'q', 'limit', 'cursor'].includes(key)) {
      return invalidField(key);
    }
    if (seen.has(key)) return invalidField(key);
    seen.add(key);
    if (key === 'mine') {
      if (value !== 'true' && value !== 'false') return invalidField('mine');
      out.mine = value === 'true';
    } else if (key === 'limit') {
      const limit = parseU32(value);
      if (limit === null) return invalidField('limit');
      out.limit = limit;
    } else if (key === 'cursor') {
      out.cursor = value;
    } else if (key === 'projectId') {
      out.projectId = value;
    } else if (key === 'productId') {
      out.productId = value;
    } else {
      out.q = value;
    }
  }
  return ok(out);
}

export function parseExpectedVersionQuery(ctx: RequestContext): Res<number | undefined> {
  let expected: number | undefined;
  let seen = false;
  for (const [key, value] of queryPairs(ctx.rawQuery)) {
    if (key !== 'expectedVersion') return invalidField(key);
    if (seen) return invalidField('expectedVersion');
    seen = true;
    const parsed = parseI64(value);
    if (parsed === null) return invalidField('expectedVersion');
    expected = parsed;
  }
  return ok(expected);
}

export function encodeNameCursor(name: string, id: string): string {
  const bytes = new TextEncoder().encode(`${id}\n${name}`);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function decodeNameCursor(
  raw: string
): Res<{ name: string; id: string }> {
  if (raw.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(raw)) {
    return invalidField('cursor');
  }
  const bytes = new Uint8Array(raw.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return invalidField('cursor');
  }
  const newline = text.indexOf('\n');
  if (newline === -1) return invalidField('cursor');
  const idRaw = text.slice(0, newline);
  const name = text.slice(newline + 1);
  const parsed = parseUuid(idRaw);
  if (!parsed) return invalidField('cursor');
  return ok({ name, id: parsed });
}

export type WorkItem = Omit<Schema['WorkItemDetail'], 'fieldValues'> & {
  fieldValues: Record<string, unknown>;
};
