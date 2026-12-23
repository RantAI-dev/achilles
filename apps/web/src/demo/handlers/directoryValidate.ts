import type { WorkingHours } from '../directoryStore';
import { parseTimeMinutes } from '../directoryStore';
import timeZonesFixture from '../fixtures/time-zones.json';
import {
  charLength,
  collectUnknownFields,
  escapeJsonPointer,
  type FieldError,
  fieldError,
  hasControlChars,
  trimWhitespace,
} from '../http';
import { APPEARANCE_KEYS, appearanceShapeErrors } from '../appearance';

export const MAX_DEPARTMENT_DEPTH = 10;
export const MAX_DEPARTMENTS_PER_ORG = 1000;
export const MAX_JOB_TITLE_LEN = 120;

const VALID_TIME_ZONES = new Set<string>(timeZonesFixture);
const START_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const END_TIME_RE = /^(?:([01]\d|2[0-3]):[0-5]\d|24:00)$/;

const CREATE_DEPARTMENT_KEYS = new Set(['name', 'parentId', 'headId', ...APPEARANCE_KEYS]);
const PATCH_DEPARTMENT_KEYS = new Set(['name', 'parentId', 'headId', ...APPEARANCE_KEYS]);
const CREATE_USER_GROUP_KEYS = new Set(['handle', 'name', 'description', 'memberIds', ...APPEARANCE_KEYS]);
const PATCH_USER_GROUP_KEYS = new Set(['handle', 'name', 'description', ...APPEARANCE_KEYS]);
const PATCH_PROFILE_KEYS = new Set(['departmentId', 'jobTitle', 'timeZone', 'workingHours']);
const WORKING_HOURS_KEYS = new Set(['days', 'start', 'end']);

export function isValidTimeZone(value: string): boolean {
  return VALID_TIME_ZONES.has(value);
}

export function validateJobTitle(raw: string): { ok: true; value: string } | { ok: false; error: FieldError } {
  const trimmed = trimWhitespace(raw);
  if (charLength(trimmed) > MAX_JOB_TITLE_LEN || hasControlChars(trimmed)) {
    return {
      ok: false,
      error: fieldError('/jobTitle', 'invalid', 'Use at most 120 characters without control characters.'),
    };
  }
  return { ok: true, value: trimmed };
}

export function validateCreateDepartmentShape(obj: Record<string, unknown>): FieldError[] {
  const errors = [...collectUnknownFields(obj, CREATE_DEPARTMENT_KEYS), ...appearanceShapeErrors(obj)];
  if (!('name' in obj)) {
    errors.push(fieldError('/name', 'required', 'name is required.'));
  } else if (typeof obj.name !== 'string') {
    errors.push(fieldError('/name', 'invalid_type', 'name must be a string.'));
  }
  for (const key of ['parentId', 'headId'] as const) {
    if (key in obj && obj[key] !== null && typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  return errors;
}

export function validatePatchDepartmentShape(obj: Record<string, unknown>): FieldError[] {
  const errors = [...collectUnknownFields(obj, PATCH_DEPARTMENT_KEYS), ...appearanceShapeErrors(obj)];
  for (const key of ['name', 'parentId', 'headId'] as const) {
    if (key in obj && obj[key] !== null && typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  return errors;
}

export function validateCreateUserGroupShape(obj: Record<string, unknown>): FieldError[] {
  const errors = [...collectUnknownFields(obj, CREATE_USER_GROUP_KEYS), ...appearanceShapeErrors(obj)];
  for (const key of ['handle', 'name'] as const) {
    if (!(key in obj)) {
      errors.push(fieldError(`/${key}`, 'required', `${key} is required.`));
    } else if (typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  if ('description' in obj && obj.description !== null && typeof obj.description !== 'string') {
    errors.push(fieldError('/description', 'invalid_type', 'description must be a string.'));
  }
  if ('memberIds' in obj && obj.memberIds !== null) {
    if (!Array.isArray(obj.memberIds) || obj.memberIds.some((id) => typeof id !== 'string')) {
      errors.push(fieldError('/memberIds', 'invalid_type', 'memberIds must be an array of strings.'));
    }
  }
  return errors;
}

export function validatePatchUserGroupShape(obj: Record<string, unknown>): FieldError[] {
  const errors = [...collectUnknownFields(obj, PATCH_USER_GROUP_KEYS), ...appearanceShapeErrors(obj)];
  for (const key of ['handle', 'name', 'description'] as const) {
    if (key in obj && obj[key] !== null && typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  return errors;
}

export function validateWorkingHoursShape(raw: unknown): FieldError[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return [fieldError('/workingHours', 'invalid_type', 'workingHours must be an object.')];
  }
  const wh = raw as Record<string, unknown>;
  const errors: FieldError[] = [];
  for (const key of Object.keys(wh)) {
    if (!WORKING_HOURS_KEYS.has(key)) {
      errors.push(
        fieldError(`/workingHours/${escapeJsonPointer(key)}`, 'unknown_field', `Unknown field "${key}".`)
      );
    }
  }
  if (!('days' in wh)) {
    errors.push(fieldError('/workingHours/days', 'required', 'days is required.'));
  } else if (
    !Array.isArray(wh.days) ||
    wh.days.some((d) => typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 255)
  ) {
    errors.push(fieldError('/workingHours/days', 'invalid_type', 'days must be an array of integers.'));
  }
  for (const key of ['start', 'end'] as const) {
    if (!(key in wh)) {
      errors.push(fieldError(`/workingHours/${key}`, 'required', `${key} is required.`));
    } else if (typeof wh[key] !== 'string') {
      errors.push(fieldError(`/workingHours/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  return errors;
}

export function validateWorkingHoursDomain(
  wh: Record<string, unknown>
): { ok: true; value: WorkingHours } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const days = wh.days as number[];
  const start = wh.start as string;
  const end = wh.end as string;

  if (days.length === 0 || days.some((d) => d < 1 || d > 7) || new Set(days).size !== days.length) {
    errors.push(fieldError('/workingHours/days', 'invalid', 'Use unique ISO weekdays from 1 to 7.'));
  }
  const startOk = START_TIME_RE.test(start);
  if (!startOk) {
    errors.push(fieldError('/workingHours/start', 'invalid', 'Use HH:MM from 00:00 to 23:59.'));
  }
  const endOk = END_TIME_RE.test(end);
  if (!endOk) {
    errors.push(fieldError('/workingHours/end', 'invalid', 'Use HH:MM from 00:01 to 24:00.'));
  }
  if (startOk && endOk && parseTimeMinutes(start) >= parseTimeMinutes(end)) {
    errors.push(fieldError('/workingHours/end', 'invalid', 'End time must be after start time.'));
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      days: [...days].sort((a, b) => a - b),
      start,
      end,
    },
  };
}

export function validatePatchProfileShape(obj: Record<string, unknown>): FieldError[] {
  const errors = collectUnknownFields(obj, PATCH_PROFILE_KEYS);
  for (const key of ['departmentId', 'jobTitle', 'timeZone'] as const) {
    if (key in obj && obj[key] !== null && typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  if ('workingHours' in obj && obj.workingHours !== null) {
    errors.push(...validateWorkingHoursShape(obj.workingHours));
  }
  return errors;
}
