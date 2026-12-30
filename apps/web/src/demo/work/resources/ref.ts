import {
  charLength,
  errorResponse,
  type FieldError,
  fieldError,
  hasControlChars,
  parseUuid,
  trimWhitespace,
} from '../../http';
import type { Schema } from '../state';

const ALLOWED_SOURCE_MODULES = new Set(['workspace', 'chat', 'meetings', 'calendar', 'mail', 'base']);
const ALLOWED_PART_TYPES = new Set([
  'action_item',
  'message',
  'thread',
  'block',
  'record',
  'field',
  'event',
  'attachment',
  'comment',
  'doc',
]);
const TYPES_BY_MODULE: Record<string, ReadonlySet<string>> = {
  workspace: new Set(['document', 'base', 'file', 'sheet', 'slide', 'form']),
  chat: new Set(['channel', 'conversation', 'message', 'thread']),
  meetings: new Set(['meeting']),
  calendar: new Set(['event']),
  mail: new Set(['thread', 'message']),
  base: new Set(['base', 'table', 'record', 'field']),
};
const REF_KEYS = new Set([
  'sourceModule',
  'resourceType',
  'resourceId',
  'partType',
  'partId',
  'revisionId',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(
  raw: string,
  max: number,
  field: string,
  errors: FieldError[],
): string | null {
  const trimmed = trimWhitespace(raw);
  if (trimmed.length === 0 || charLength(trimmed) > max || hasControlChars(trimmed)) {
    errors.push(fieldError(field, 'invalid_value', 'Check the value of this field.'));
    return null;
  }
  return trimmed;
}

function optionalText(
  raw: unknown,
  max: number,
  field: string,
  errors: FieldError[],
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    errors.push(fieldError(field, 'invalid_type', 'Must be a string or null.'));
    return null;
  }
  const trimmed = trimWhitespace(raw);
  if (trimmed.length === 0) return null;
  if (charLength(trimmed) > max || hasControlChars(trimmed)) {
    errors.push(fieldError(field, 'invalid_value', 'Check the value of this field.'));
    return null;
  }
  return trimmed;
}

/** Validates and normalizes one `ResourceRef` (C06) with field-addressed 400 errors. */
export function parseResourceRef(
  raw: unknown,
  prefix: string,
  requestId: string,
): { ok: true; value: Schema['ResourceRef'] } | { ok: false; response: Response } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      response: errorResponse('invalid_request', requestId, {
        errors: [fieldError(prefix || '/', 'invalid_type', 'Must be an object.')],
      }),
    };
  }
  const errors: FieldError[] = [];
  for (const key of Object.keys(raw)) {
    if (!REF_KEYS.has(key)) {
      errors.push(fieldError(`${prefix}/${key}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  let sourceModuleRaw: unknown = raw.sourceModule;
  if (typeof sourceModuleRaw !== 'string') {
    errors.push(fieldError(`${prefix}/sourceModule`, 'invalid_type', 'Must be a string.'));
    sourceModuleRaw = '';
  }
  const sourceModule = trimWhitespace(sourceModuleRaw as string);
  if (!ALLOWED_SOURCE_MODULES.has(sourceModule)) {
    errors.push(fieldError(`${prefix}/sourceModule`, 'invalid_value', 'Unknown source module.'));
  }
  let resourceTypeRaw: unknown = raw.resourceType;
  if (typeof resourceTypeRaw !== 'string') {
    errors.push(fieldError(`${prefix}/resourceType`, 'invalid_type', 'Must be a string.'));
    resourceTypeRaw = '';
  }
  const resourceType = cleanText(
    resourceTypeRaw as string,
    60,
    `${prefix}/resourceType`,
    errors,
  );
  if (resourceType !== null) {
    if (!/^[a-z0-9_-]+$/.test(resourceType)) {
      errors.push(fieldError(`${prefix}/resourceType`, 'invalid_value', 'Check the value of this field.'));
    } else if (!TYPES_BY_MODULE[sourceModule]?.has(resourceType)) {
      errors.push(fieldError(`${prefix}/resourceType`, 'invalid_value', 'Check the value of this field.'));
    }
  }
  let resourceIdRaw: unknown = raw.resourceId;
  if (typeof resourceIdRaw !== 'string') {
    errors.push(fieldError(`${prefix}/resourceId`, 'invalid_type', 'Must be a string.'));
    resourceIdRaw = '';
  }
  const rawResourceId = cleanText(resourceIdRaw as string, 160, `${prefix}/resourceId`, errors);
  let resourceId = rawResourceId;
  if (rawResourceId !== null && ['workspace', 'chat', 'meetings', 'calendar'].includes(sourceModule)) {
    const canonical = parseUuid(rawResourceId);
    if (canonical === null) {
      errors.push(fieldError(`${prefix}/resourceId`, 'invalid_value', 'Use a valid UUID.'));
    } else {
      resourceId = canonical;
    }
  }
  const partType = optionalText(raw.partType, 60, `${prefix}/partType`, errors);
  let partId = optionalText(raw.partId, 160, `${prefix}/partId`, errors);
  if ((partType !== null) !== (partId !== null)) {
    errors.push(fieldError(`${prefix}/partType`, 'invalid_value', 'partType and partId must be paired.'));
  } else if (partType !== null && !ALLOWED_PART_TYPES.has(partType)) {
    errors.push(fieldError(`${prefix}/partType`, 'invalid_value', 'Check the value of this field.'));
  }
  if ((sourceModule === 'chat' || sourceModule === 'meetings') && partId !== null) {
    const canonicalPart = parseUuid(partId);
    if (canonicalPart !== null) partId = canonicalPart;
  }
  const revisionId = optionalText(raw.revisionId, 120, `${prefix}/revisionId`, errors);
  if (errors.length > 0) {
    return { ok: false, response: errorResponse('invalid_request', requestId, { errors }) };
  }
  return {
    ok: true,
    value: {
      sourceModule,
      resourceType: resourceType!,
      resourceId: resourceId!,
      partType,
      partId,
      revisionId,
    },
  };
}
