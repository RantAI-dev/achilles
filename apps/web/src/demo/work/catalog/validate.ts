import {
  charLength,
  escapeJsonPointer,
  errorResponse,
  type FieldError,
  fieldError,
  parseRawQuery,
  parseUuid,
  readJsonObject,
  trimWhitespace,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';

export type NullMode = 'none' | 'null' | 'ignore';

export interface FieldSpec {
  kind: 'string' | 'bool' | 'int' | 'number' | 'stringList' | 'keyResults';
  required?: boolean;
  nullMode?: NullMode;
  hasDefault?: boolean;
  defaultValue?: unknown;
  min?: number;
  max?: number;
}

export const reqStr: FieldSpec = { kind: 'string', required: true };
export const optStr: FieldSpec = { kind: 'string', nullMode: 'null' };
export const updStr: FieldSpec = { kind: 'string', nullMode: 'ignore' };
export const defStr = (value: string): FieldSpec => ({
  kind: 'string',
  hasDefault: true,
  defaultValue: value,
});
export const defBool = (value: boolean): FieldSpec => ({
  kind: 'bool',
  hasDefault: true,
  defaultValue: value,
});
export const reqInt: FieldSpec = { kind: 'int', required: true, min: -9007199254740991, max: 9007199254740991 };
export const optInt: FieldSpec = {
  kind: 'int',
  nullMode: 'ignore',
  min: -9007199254740991,
  max: 9007199254740991,
};
export const rankInt: FieldSpec = { kind: 'int', min: -2147483648, max: 2147483647 };
export const rankIntOpt: FieldSpec = { ...rankInt, nullMode: 'ignore' };
export const reqNum: FieldSpec = { kind: 'number', required: true };
export const reqStrList: FieldSpec = { kind: 'stringList', required: true };
export const defStrList: FieldSpec = { kind: 'stringList', hasDefault: true, defaultValue: [] };
export const optStrList: FieldSpec = { kind: 'stringList', nullMode: 'ignore' };
export const defKeyResults: FieldSpec = { kind: 'keyResults', hasDefault: true, defaultValue: [] };
export const optKeyResults: FieldSpec = { kind: 'keyResults', nullMode: 'ignore' };

const KEY_RESULT_FIELDS: Record<string, FieldSpec> = { title: reqStr, ownerId: optStr };

function parseFields(
  obj: Record<string, unknown>,
  fields: Record<string, FieldSpec>,
  prefix: string,
  errors: FieldError[],
): Record<string, unknown> {
  const allowed = new Set(Object.keys(fields));
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(
        fieldError(`${prefix}/${escapeJsonPointer(key)}`, 'unknown_field', `Unknown field "${key}".`),
      );
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(fields)) {
    const path = `${prefix}/${key}`;
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      if (spec.required) errors.push(fieldError(path, 'required', `${key} is required.`));
      else if (spec.hasDefault) out[key] = Array.isArray(spec.defaultValue) ? [] : spec.defaultValue;
      continue;
    }
    const raw = obj[key];
    if (raw === null) {
      if (spec.nullMode === 'null') out[key] = null;
      else if (spec.nullMode === 'ignore') {
        // Explicit null clears the distinction only for fields with ignore-null update semantics.
      } else errors.push(fieldError(path, 'invalid_type', `${key} cannot be null.`));
      continue;
    }
    if (raw === undefined) {
      errors.push(fieldError(path, 'invalid_type', `${key} must be a JSON value.`));
      continue;
    }
    if (spec.kind === 'string') {
      if (typeof raw !== 'string') errors.push(fieldError(path, 'invalid_type', `${key} must be a string.`));
      else out[key] = raw;
    } else if (spec.kind === 'bool') {
      if (typeof raw !== 'boolean') errors.push(fieldError(path, 'invalid_type', `${key} must be a boolean.`));
      else out[key] = raw;
    } else if (spec.kind === 'int') {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || !Number.isSafeInteger(raw)) {
        errors.push(fieldError(path, 'invalid_type', `${key} must be an integer.`));
      } else if ((spec.min !== undefined && raw < spec.min) || (spec.max !== undefined && raw > spec.max)) {
        errors.push(fieldError(path, 'out_of_range', `${key} is out of range.`));
      } else out[key] = raw;
    } else if (spec.kind === 'number') {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        errors.push(fieldError(path, 'invalid_type', `${key} must be a number.`));
      } else out[key] = raw;
    } else if (spec.kind === 'stringList') {
      if (!Array.isArray(raw)) {
        errors.push(fieldError(path, 'invalid_type', `${key} must be a list.`));
        continue;
      }
      let itemError = false;
      raw.forEach((item, index) => {
        if (typeof item !== 'string') {
          itemError = true;
          errors.push(fieldError(`${path}/${index}`, 'invalid_type', 'List entries must be strings.'));
        }
      });
      if (!itemError) out[key] = raw as string[];
    } else {
      if (!Array.isArray(raw)) {
        errors.push(fieldError(path, 'invalid_type', `${key} must be a list.`));
        continue;
      }
      const items: Record<string, unknown>[] = [];
      raw.forEach((item, index) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          errors.push(fieldError(`${path}/${index}`, 'invalid_type', 'Entry must be an object.'));
          return;
        }
        items.push(parseFields(item as Record<string, unknown>, KEY_RESULT_FIELDS, `${path}/${index}`, errors));
      });
      out[key] = items;
    }
  }
  return out;
}

export function parseBody<T extends Record<string, unknown>>(
  obj: Record<string, unknown>,
  fields: Record<string, FieldSpec>,
): { ok: true; value: T } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const value = parseFields(obj, fields, '', errors);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: value as T };
}

export type BodyOutcome<T extends Record<string, unknown>> =
  | { ok: true; body: T; raw: Record<string, unknown> }
  | { ok: false; response: Response };

export async function readBody<T extends Record<string, unknown>>(
  ctx: RequestContext,
  fields: Record<string, FieldSpec>,
): Promise<BodyOutcome<T>> {
  const raw = await readJsonObject(ctx.init.body);
  if (!raw) return { ok: false, response: errorResponse('invalid_request', ctx.requestId) };
  const parsed = parseBody<T>(raw, fields);
  if (!parsed.ok) {
    return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors }) };
  }
  return { ok: true, body: parsed.value, raw };
}

export function invalidFieldResponse(
  ctx: RequestContext,
  field: string,
  message = 'Use a valid value.',
): Response {
  return errorResponse('invalid_request', ctx.requestId, {
    errors: [fieldError(field, 'invalid', message)],
  });
}

export function pathUuid(
  ctx: RequestContext,
  param: string,
): { ok: true; value: string } | { ok: false; response: Response } {
  const id = parseUuid(ctx.params[param] ?? '');
  if (!id) return { ok: false, response: invalidFieldResponse(ctx, param, 'Use a valid UUID.') };
  return { ok: true, value: id };
}

export function textWithin(raw: string, max: number): string | null {
  const trimmed = trimWhitespace(raw);
  const count = charLength(trimmed);
  if (count === 0 || count > max) return null;
  return trimmed;
}

export function lengthOk(raw: string, max: number): boolean {
  return charLength(raw) <= max;
}

export function uniqueIds(
  ctx: RequestContext,
  raw: readonly string[],
  field: string,
  max: number,
): { ok: true; value: string[] } | { ok: false; response: Response } {
  if (raw.length > max) return { ok: false, response: invalidFieldResponse(ctx, field, `Use at most ${max} ids.`) };
  const ids: string[] = [];
  for (const entry of raw) {
    const id = parseUuid(entry);
    if (!id || ids.includes(id)) {
      return { ok: false, response: invalidFieldResponse(ctx, field, 'Use unique valid UUIDs.') };
    }
    ids.push(id);
  }
  return { ok: true, value: ids };
}

export function isIsoDate(raw: string): boolean {
  if (raw.length !== 10 || raw[4] !== '-' || raw[7] !== '-') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const maxDay =
    month === 4 || month === 6 || month === 9 || month === 11
      ? 30
      : month === 2
        ? (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
          ? 29
          : 28
        : 31;
  return day <= maxDay;
}

export function parseQuery(
  ctx: RequestContext,
  allowed: readonly string[],
): { ok: true; values: Map<string, string> } | { ok: false; response: Response } {
  const parsed = parseRawQuery(ctx.rawQuery);
  const allowedSet = new Set(allowed);
  const errors: FieldError[] = [];
  for (const key of parsed.invalidKeys) {
    errors.push(fieldError(key, 'invalid', 'Use a valid query value.'));
  }
  for (const key of parsed.values.keys()) {
    if (!allowedSet.has(key) && !parsed.invalidKeys.has(key)) {
      errors.push(fieldError(key, 'invalid', `Unknown query parameter "${key}".`));
    }
  }
  if (errors.length > 0) {
    return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors }) };
  }
  return { ok: true, values: parsed.values };
}

export function boolQuery(
  ctx: RequestContext,
  values: Map<string, string>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false; response: Response } {
  if (!values.has(key)) return { ok: true, value: undefined };
  const raw = values.get(key) ?? '';
  if (raw === 'true') return { ok: true, value: true };
  if (raw === 'false') return { ok: true, value: false };
  return { ok: false, response: invalidFieldResponse(ctx, key, 'Use true or false.') };
}

export function uuidQuery(
  ctx: RequestContext,
  values: Map<string, string>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false; response: Response } {
  if (!values.has(key)) return { ok: true, value: undefined };
  const id = parseUuid(values.get(key) ?? '');
  if (!id) return { ok: false, response: invalidFieldResponse(ctx, key, 'Use a valid UUID.') };
  return { ok: true, value: id };
}

export interface PageRequest {
  limit: number;
  after: string;
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export function parsePage(
  ctx: RequestContext,
  values: Map<string, string>,
): { ok: true; page: PageRequest } | { ok: false; response: Response } {
  const errors: FieldError[] = [];
  let limit = 50;
  if (values.has('limit')) {
    const raw = values.get('limit') ?? '';
    if (!/^\+?\d+$/.test(raw)) {
      errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
    } else {
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed > 4294967295 || parsed === 0) {
        errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
      } else {
        limit = Math.min(parsed, 100);
      }
    }
  }
  let after = NIL_UUID;
  if (values.has('cursor')) {
    const id = parseUuid(values.get('cursor') ?? '');
    if (!id) errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
    else after = id;
  }
  if (errors.length > 0) {
    return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors }) };
  }
  return { ok: true, page: { limit, after } };
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function pageOf<T>(
  rows: readonly T[],
  getId: (row: T) => string,
  page: PageRequest,
): { data: T[]; nextCursor: string | null } {
  const sorted = [...rows]
    .filter((row) => getId(row) > page.after)
    .sort((a, b) => compareIds(getId(a), getId(b)));
  const hasMore = sorted.length > page.limit;
  const data = hasMore ? sorted.slice(0, page.limit) : sorted;
  const last = data[data.length - 1];
  return { data, nextCursor: hasMore && last !== undefined ? getId(last) : null };
}
