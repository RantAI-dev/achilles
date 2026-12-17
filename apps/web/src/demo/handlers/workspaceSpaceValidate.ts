import { charLength, collectUnknownFields, fieldError, type FieldError, hasControlChars, parseUuid, trimWhitespace } from '../http';
import type { SpaceDefaultAccess, SpaceVisibility } from '../workspaceStore';

export const SPACE_ICONS = ['book', 'layers', 'briefcase', 'megaphone', 'users', 'lock'];
const VISIBILITIES: readonly string[] = ['company', 'team', 'private'];
const DEFAULT_ACCESSES: readonly string[] = ['view', 'edit'];
const TEXT_KEYS = ['name', 'description', 'icon', 'visibility', 'defaultAccess', 'teamId'] as const;
const ID_LIST_KEYS = ['managerIds', 'memberIds'] as const;

export const CREATE_SPACE_KEYS = new Set([...TEXT_KEYS, ...ID_LIST_KEYS]);
export const PATCH_SPACE_KEYS = new Set<string>(TEXT_KEYS);

/** The fields of a Space write after the serde-style checks: strings and ids, nothing about the caller yet. */
export interface SpaceWriteFields {
  name?: string;
  description?: string;
  icon?: string;
  visibility?: SpaceVisibility;
  defaultAccess?: SpaceDefaultAccess;
  teamId?: string | null;
  managerIds?: string[];
  memberIds?: string[];
}

export type ShapeResult = { ok: true; fields: SpaceWriteFields } | { ok: false; errors: FieldError[] };

/**
 * The shape of a create or PATCH body: unknown fields, wrong types, bad enum values and non-UUID ids are
 * 400s that name the field. On create an explicit null means the field is absent; on PATCH it is refused,
 * except teamId, where null clears the team.
 */
export function parseSpaceShape(obj: Record<string, unknown>, allowed: Set<string>, patch: boolean): ShapeResult {
  const errors: FieldError[] = collectUnknownFields(obj, allowed);
  const fields: SpaceWriteFields = {};
  for (const key of TEXT_KEYS) {
    if (!(key in obj)) continue;
    const value = obj[key];
    if (value === null) {
      if (patch && key === 'teamId') fields.teamId = null;
      else if (patch) errors.push(fieldError(`/${key}`, 'invalid', 'This field must not be null.'));
      continue;
    }
    if (typeof value !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
      continue;
    }
    if (key === 'visibility' && !VISIBILITIES.includes(value)) {
      errors.push(fieldError('/visibility', 'invalid', 'Use company, team or private.'));
    } else if (key === 'defaultAccess' && !DEFAULT_ACCESSES.includes(value)) {
      errors.push(fieldError('/defaultAccess', 'invalid', 'Use view or edit.'));
    } else if (key === 'icon' && !SPACE_ICONS.includes(value)) {
      errors.push(fieldError('/icon', 'invalid', 'Use a listed icon.'));
    } else if (key === 'teamId' && parseUuid(value) === null) {
      errors.push(fieldError('/teamId', 'invalid', 'Use a valid UUID.'));
    } else {
      (fields as Record<string, string>)[key] = key === 'teamId' ? parseUuid(value)! : value;
    }
  }
  for (const key of ID_LIST_KEYS) {
    if (!(key in obj)) continue;
    const value = obj[key];
    if (value === null) continue;
    if (!Array.isArray(value)) {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a list.`));
      continue;
    }
    const ids: string[] = [];
    value.forEach((item, index) => {
      const id = typeof item === 'string' ? parseUuid(item) : null;
      if (id !== null) ids.push(id);
      else errors.push(fieldError(`/${key}/${index}`, typeof item === 'string' ? 'invalid' : 'invalid_type', 'Use a valid UUID.'));
    });
    fields[key] = ids;
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, fields };
}

/** Errors in a name: 1 to 120 characters after trimming, with no control characters. */
export function nameError(raw: string): FieldError | null {
  const name = trimWhitespace(raw);
  const length = charLength(name);
  if (length < 1 || length > 120 || hasControlChars(name)) {
    return fieldError('/name', 'invalid', 'Use 1 to 120 characters, with no control characters.');
  }
  return null;
}

export function descriptionError(raw: string): FieldError | null {
  if (charLength(raw) > 1000) return fieldError('/description', 'invalid', 'Use at most 1000 characters.');
  return raw.includes('\0') ? fieldError('/description', 'invalid', 'Description cannot contain a NUL character.') : null;
}

const CREATE_PARSE_ORDER = ['/visibility', '/defaultAccess', '/icon', '/teamId', '/managerIds', '/memberIds'];

/**
 * The first refusal, in the server's order: an unknown or mistyped field, then the fields as it parses them.
 * For the first kind the server names no field; the demo names it, as its other handlers do.
 */
export function firstParseError(errors: FieldError[]): FieldError {
  const rank = (error: FieldError): number =>
    error.code === 'invalid_type' ? -1 : CREATE_PARSE_ORDER.findIndex((field) => error.field === field || error.field.startsWith(`${field}/`));
  return errors.reduce((first, error) => (rank(error) < rank(first) ? error : first));
}
