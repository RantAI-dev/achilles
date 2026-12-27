import { isExplorer } from '../../../modules/tasks/workQuery/validation';
import { charLength, type FieldError, fieldError, trimWhitespace } from '../../http';

export const ALLOWED_CATEGORIES = [
  'triage',
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'declined',
];
export const ALLOWED_PRIORITIES = ['low', 'medium', 'high', 'urgent'];
export const ALLOWED_LAYOUTS = ['list', 'board', 'timeline', 'calendar', 'table'];
export const ALLOWED_GROUP_BY = [
  'none',
  'category',
  'status',
  'priority',
  'assignee',
  'team',
  'project',
  'type',
  'product',
];
export const ALLOWED_FILTER_KEYS = new Set([
  'q',
  'explorer',
  'projectId',
  'productId',
  'featureId',
  'teamId',
  'assigneeId',
  'typeId',
  'typeKey',
  'category',
  'priority',
  'sprintId',
  'source',
  'label',
  'dueFromOn',
  'dueToOn',
  'isBlocked',
  'isUnassigned',
  'isUnassignedToProject',
  'isUnassignedToTeam',
  'archive',
]);
export const ALLOWED_SORTS = ['dueOn', 'createdAt', 'updatedAt', 'priority', 'title', 'key', 'rank', 'id'];

export type Checked<T> = { ok: true; value: T } | { ok: false; error: FieldError };

function fail(field: string, code = 'invalid_value', message = 'Check the value of this field.'): { ok: false; error: FieldError } {
  return { ok: false, error: fieldError(field, code, message) };
}

export function validateDateValue(raw: string, field: string): Checked<string> {
  if (raw.length !== 10 || raw[4] !== '-' || raw[7] !== '-') return fail(field);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return fail(field);
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (year < 1900 || year > 9999 || month < 1 || month > 12) return fail(field);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day < 1 || day > maxDay) return fail(field);
  return { ok: true, value: raw };
}

export function validateTimestampValue(raw: string, field: string): Checked<string> {
  if (raw.length < 20 || raw.length > 35) return fail(field);
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/.exec(raw);
  if (!match) return fail(field);
  const date = validateDateValue(match[1]!, field);
  if (!date.ok) return date;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) return fail(field);
  const millis = Number((match[5] ?? '').padEnd(3, '0').slice(0, 3) || '0');
  const normalized = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${String(millis).padStart(3, '0')}Z`;
  return { ok: true, value: normalized };
}

export function validateTitleValue(raw: string, field: string): Checked<string> {
  const trimmed = trimWhitespace(raw);
  const len = charLength(trimmed);
  if (len < 1 || len > 160) return fail(field);
  return { ok: true, value: trimmed };
}

export function normalizeTypeKey(raw: string, field: string): Checked<string> {
  const trimmed = trimWhitespace(raw).replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  if (!/^[a-z0-9_-]{1,60}$/.test(trimmed)) return fail(field);
  return { ok: true, value: trimmed };
}

export function validatePriorityValue(raw: string, field: string): Checked<string> {
  if (!ALLOWED_PRIORITIES.includes(raw)) return fail(field);
  return { ok: true, value: raw };
}

export function validateCategoryValue(raw: string, field: string): Checked<string> {
  if (!ALLOWED_CATEGORIES.includes(raw)) return fail(field);
  return { ok: true, value: raw };
}

export function validateLabelsValue(labels: string[], field: string): Checked<string[]> {
  if (labels.length > 50) return fail(field);
  const out: string[] = [];
  for (const raw of labels) {
    const trimmed = trimWhitespace(raw);
    const len = charLength(trimmed);
    if (len < 1 || len > 60) return fail(field);
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return { ok: true, value: out };
}

export function validateChecklistTexts(texts: string[], field: string): Checked<string[]> {
  if (texts.length > 100) return fail(field);
  const out: string[] = [];
  for (const raw of texts) {
    const trimmed = trimWhitespace(raw);
    const len = charLength(trimmed);
    if (len < 1 || len > 160) return fail(field);
    out.push(trimmed);
  }
  return { ok: true, value: out };
}

export function validateDateRange(
  startOn: string | null,
  dueOn: string | null,
  field: string,
): FieldError | null {
  if (startOn !== null && dueOn !== null && startOn > dueOn) return fieldError(field, 'invalid_value', 'Check the value of this field.');
  return null;
}

const SORT_FIELD_NAMES: Record<string, string> = {
  dueOn: 'DueOn',
  createdAt: 'CreatedAt',
  updatedAt: 'UpdatedAt',
  priority: 'Priority',
  title: 'Title',
  key: 'Key',
  rank: 'Rank',
  id: 'Id',
};

export function parseSortValue(raw: string, field: string): Checked<{ field: string; descending: boolean }> {
  const descending = raw.startsWith('-');
  const name = descending ? raw.slice(1) : raw;
  if (!ALLOWED_SORTS.includes(name)) return fail(field);
  return { ok: true, value: { field: SORT_FIELD_NAMES[name]!, descending } };
}

export function validateViewName(raw: string, field: string): Checked<string> {
  const trimmed = trimWhitespace(raw);
  const len = charLength(trimmed);
  if (len < 1 || len > 120) return fail(field);
  return { ok: true, value: trimmed };
}

export function validateViewFilters(filters: Record<string, unknown>, field: string): FieldError | null {
  for (const key of Object.keys(filters)) {
    if (key === 'explorer' && !isExplorer(filters[key])) {
      return fieldError(field + '/explorer', 'invalid_value', 'Check the value of this field.');
    }
    if (key === 'focusKind' || key === 'focusId' || !ALLOWED_FILTER_KEYS.has(key)) {
      return fieldError(`${field}/${key}`, 'invalid_value', 'Check the value of this field.');
    }
  }
  return null;
}

export function validateViewLayout(raw: string, field: string): FieldError | null {
  return ALLOWED_LAYOUTS.includes(raw) ? null : fieldError(field, 'invalid_value', 'Check the value of this field.');
}

export function validateViewGroupBy(raw: string | null, field: string): FieldError | null {
  if (raw !== null && !ALLOWED_GROUP_BY.includes(raw)) return fieldError(field, 'invalid_value', 'Check the value of this field.');
  return null;
}

export function validateViewColumns(columns: string[], field: string): Checked<string[]> {
  if (columns.length > 30) return fail(field);
  const out: string[] = [];
  for (const raw of columns) {
    const trimmed = trimWhitespace(raw);
    const len = charLength(trimmed);
    if (len < 1 || len > 60) return fail(field);
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return { ok: true, value: out };
}

export function charCount(raw: string): number {
  return charLength(raw);
}

export function utf8Length(raw: string): number {
  return new TextEncoder().encode(raw).length;
}
