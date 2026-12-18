import { randomUuid } from '../../../lib/randomUuid';
import type { RequestContext } from '../../handlers/auth';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  escapeJsonPointer,
  fieldError,
  type FieldError,
  parseUuid,
  trimWhitespace,
} from '../../http';

export function invalidBody(ctx: RequestContext, errors?: FieldError[]): Response {
  return errorResponse(
    'invalid_request',
    ctx.requestId,
    errors && errors.length > 0 ? { errors } : undefined
  );
}

export function invalidField(
  ctx: RequestContext,
  field: string,
  code = 'invalid',
  message = 'Use a valid value.'
): Response {
  return errorResponse('invalid_request', ctx.requestId, {
    errors: [fieldError(field, code, message)],
  });
}

export function notFound(ctx: RequestContext): Response {
  return errorResponse('not_found', ctx.requestId);
}

export function denied(ctx: RequestContext): Response {
  return errorResponse('permission_denied', ctx.requestId);
}

export function conflict(ctx: RequestContext): Response {
  return errorResponse('conflict', ctx.requestId);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function newId(): string {
  return randomUuid();
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function parseIdValue(
  ctx: RequestContext,
  raw: string,
  field: string
): { ok: true; value: string } | { ok: false; response: Response } {
  const parsed = parseUuid(raw);
  if (!parsed) return { ok: false, response: invalidField(ctx, field) };
  return { ok: true, value: parsed };
}

export function parseOptionalInputId(
  ctx: RequestContext,
  raw: string | null,
  field: string
): { ok: true; value: string | null } | { ok: false; response: Response } {
  if (raw === null) return { ok: true, value: null };
  return parseIdValue(ctx, raw, field);
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

export function validDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days =
    month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= days;
}

export function trimmedText(raw: string, min: number, max: number): string | null {
  const value = trimWhitespace(raw);
  const count = charLength(value);
  if (count < min || count > max) return null;
  return value;
}

export function validPriority(raw: string): boolean {
  return raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'urgent';
}

export function validCurrency(raw: string): string | null {
  const value = trimWhitespace(raw);
  return /^[A-Z]{3}$/.test(value) ? value : null;
}

export function validateKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  errors: FieldError[]
): void {
  errors.push(...collectUnknownFields(obj, allowed));
}

export interface StringFieldOptions {
  required?: boolean;
  nullable?: boolean;
  path?: string;
}

export function checkStringField(
  obj: Record<string, unknown>,
  key: string,
  errors: FieldError[],
  options: StringFieldOptions = {}
): void {
  const path = options.path ?? `/${key}`;
  if (!(key in obj)) {
    if (options.required) errors.push(fieldError(path, 'required', 'This field is required.'));
    return;
  }
  const value = obj[key];
  if (value === null) {
    if (!options.nullable) errors.push(fieldError(path, 'invalid_type', 'Must be a string.'));
    return;
  }
  if (typeof value !== 'string') {
    errors.push(fieldError(path, 'invalid_type', 'Must be a string.'));
  }
}

export function checkIntField(
  obj: Record<string, unknown>,
  key: string,
  errors: FieldError[],
  options: { required?: boolean; nullable?: boolean; path?: string } = {}
): void {
  const path = options.path ?? `/${key}`;
  if (!(key in obj)) {
    if (options.required) errors.push(fieldError(path, 'required', 'This field is required.'));
    return;
  }
  const value = obj[key];
  if (value === null) {
    if (!options.nullable) errors.push(fieldError(path, 'invalid_type', 'Must be an integer.'));
    return;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    errors.push(fieldError(path, 'invalid_type', 'Must be an integer.'));
  }
}

export function checkBoolField(
  obj: Record<string, unknown>,
  key: string,
  errors: FieldError[],
  options: { required?: boolean; nullable?: boolean; path?: string } = {}
): void {
  const path = options.path ?? `/${key}`;
  if (!(key in obj)) {
    if (options.required) errors.push(fieldError(path, 'required', 'This field is required.'));
    return;
  }
  const value = obj[key];
  if (value === null) {
    if (!options.nullable) errors.push(fieldError(path, 'invalid_type', 'Must be a boolean.'));
    return;
  }
  if (typeof value !== 'boolean') {
    errors.push(fieldError(path, 'invalid_type', 'Must be a boolean.'));
  }
}

export function checkStringArrayField(
  obj: Record<string, unknown>,
  key: string,
  errors: FieldError[],
  options: { required?: boolean } = {}
): void {
  const path = `/${key}`;
  if (!(key in obj)) {
    if (options.required) errors.push(fieldError(path, 'required', 'This field is required.'));
    return;
  }
  const value = obj[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    errors.push(fieldError(path, 'invalid_type', 'Must be an array of strings.'));
  }
}

export function checkMoneyShape(
  obj: Record<string, unknown>,
  key: string,
  errors: FieldError[],
  required = true
): void {
  const path = `/${key}`;
  if (!(key in obj)) {
    if (required) errors.push(fieldError(path, 'required', 'This field is required.'));
    return;
  }
  const value = obj[key];
  if (!isPlainObject(value)) {
    errors.push(fieldError(path, 'invalid_type', 'Must be a money object.'));
    return;
  }
  for (const nested of Object.keys(value)) {
    if (nested !== 'amount' && nested !== 'currency') {
      errors.push(
        fieldError(
          `${path}/${escapeJsonPointer(nested)}`,
          'unknown_field',
          `Unknown field "${nested}".`
        )
      );
    }
  }
  checkIntField(value, 'amount', errors, { required: true, path: `${path}/amount` });
  checkStringField(value, 'currency', errors, { required: true, path: `${path}/currency` });
}

export function fieldOrNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}
