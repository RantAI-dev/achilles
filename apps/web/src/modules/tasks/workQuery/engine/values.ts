import type { Field, FieldKind, QueryContext, RowValue } from '../contract';
import {
  applyRelativeDate,
  normalizeDateValue,
  parseRelativeDate,
  resolveDateFunction,
} from './dates';
import {
  canonicalSource,
  findChoice,
  normalizeStatus,
  parseDynamicFunction,
} from './fields';

export function isEmptyRowValue(value: RowValue | boolean | undefined): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'boolean') return false;
  if (typeof value === 'number') return !Number.isFinite(value);
  if (typeof value === 'string') return value.length === 0;
  return value.every((item) => item === '');
}

export function rowScalars(value: RowValue | boolean | undefined): Array<string | number> {
  if (value === null || value === undefined) return [];
  if (typeof value === 'boolean') return [value ? 'true' : 'false'];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? [value] : [];
  return value.length > 0 ? [value] : [];
}

export function parseBooleanValue(value: string | number | boolean): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return null;
}

export function isBooleanLiteral(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === 'false' || normalized === '1' || normalized === '0';
}

export function toFiniteNumber(value: string | number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const PRIORITY_RANKS: Record<string, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export function priorityRank(value: string | number): number | null {
  const normalized = String(value).trim().toLowerCase();
  const rank = PRIORITY_RANKS[normalized];
  return rank === undefined ? null : rank;
}

export function resolveQueryValue(
  raw: string,
  kind: FieldKind,
  context: QueryContext,
): string {
  const trimmed = raw.trim();
  const fn = parseDynamicFunction(trimmed);
  if (fn) {
    if (fn.lower === 'currentuser') return context.userId;
    if (kind === 'date') {
      const date = resolveDateFunction(fn.lower, context.today);
      if (date) return date;
    }
    return raw;
  }
  if (kind === 'date') {
    const relative = parseRelativeDate(trimmed);
    if (relative) {
      const base = normalizeDateValue(context.today) ?? context.today;
      const shifted = applyRelativeDate(base, relative);
      if (shifted) return shifted;
    }
    const normalized = normalizeDateValue(trimmed);
    if (normalized) return normalized;
  }
  return raw;
}

function statusEquals(rowRaw: string, queryRaw: string, context: QueryContext): boolean {
  const rowNormalized = normalizeStatus(rowRaw);
  const queryNormalized = normalizeStatus(queryRaw);
  if (rowNormalized === queryNormalized) return true;
  const rowChoice = findChoice('status', rowRaw, context, true);
  const queryChoice = findChoice('status', queryRaw, context, true);
  if (rowChoice && queryChoice) {
    return normalizeStatus(rowChoice.value) === normalizeStatus(queryChoice.value);
  }
  if (queryChoice) return rowNormalized === normalizeStatus(queryChoice.value);
  if (rowChoice) return normalizeStatus(rowChoice.value) === queryNormalized;
  return false;
}

function choiceEquals(
  field: Field,
  rowRaw: string,
  queryRaw: string,
  context: QueryContext,
): boolean {
  if (field === 'source' && canonicalSource(rowRaw) === canonicalSource(queryRaw)) return true;
  if (rowRaw === queryRaw) return true;
  const rowChoice = findChoice(field, rowRaw, context);
  const rowId = rowChoice?.value ?? rowRaw;
  // An exact ID is never ambiguous. A name matches every choice that carries it, in any case.
  if (context.options?.[field]?.some((option) => option.value === queryRaw)) return rowId === queryRaw;
  const name = queryRaw.trim().toLowerCase();
  return rowId.toLowerCase() === name || rowChoice?.label.toLowerCase() === name;
}

export function matchesEquality(
  field: Field,
  rowValue: string | number,
  queryValue: string,
  kind: FieldKind,
  context: QueryContext,
): boolean {
  if (field === 'blocked') {
    const rowBoolean = parseBooleanValue(rowValue);
    const queryBoolean = parseBooleanValue(queryValue);
    return rowBoolean !== null && queryBoolean !== null && rowBoolean === queryBoolean;
  }
  if (kind === 'number') {
    const rowNumber = toFiniteNumber(rowValue);
    const queryNumber = toFiniteNumber(queryValue);
    return rowNumber !== null && queryNumber !== null && rowNumber === queryNumber;
  }
  if (kind === 'date') {
    const rowDate = normalizeDateValue(String(rowValue));
    const queryDate = normalizeDateValue(queryValue);
    return rowDate !== null && queryDate !== null && rowDate === queryDate;
  }
  if (field === 'status') return statusEquals(String(rowValue), queryValue, context);
  if (kind === 'choice') return choiceEquals(field, String(rowValue), queryValue, context);
  return String(rowValue) === queryValue;
}

export function matchesContains(
  field: Field,
  rowValue: string | number,
  queryValue: string,
  kind: FieldKind,
  context: QueryContext,
): boolean {
  const raw = String(rowValue);
  const needle = queryValue.toLowerCase();
  if (raw.toLowerCase().includes(needle)) return true;
  if (field === 'status') {
    const normalizedRow = normalizeStatus(raw);
    const normalizedQuery = normalizeStatus(queryValue);
    if (normalizedRow.includes(normalizedQuery)) return true;
  }
  if (kind === 'choice' || field === 'status' || field === 'blocked') {
    const choice = findChoice(field, raw, context, field === 'status');
    if (
      choice &&
      (choice.label.toLowerCase().includes(needle) || choice.value.toLowerCase().includes(needle))
    ) {
      return true;
    }
  }
  return false;
}

export function compareOrderedValues(
  field: Field,
  rowValue: string | number,
  queryValue: string,
  kind: FieldKind,
  context: QueryContext,
): number | null {
  if (field === 'blocked') {
    const rowBoolean = parseBooleanValue(rowValue);
    const queryBoolean = parseBooleanValue(queryValue);
    if (rowBoolean === null || queryBoolean === null) return null;
    return Number(rowBoolean) - Number(queryBoolean);
  }
  if (kind === 'number') {
    const rowNumber = toFiniteNumber(rowValue);
    const queryNumber = toFiniteNumber(queryValue);
    if (rowNumber === null || queryNumber === null) return null;
    return rowNumber === queryNumber ? 0 : rowNumber < queryNumber ? -1 : 1;
  }
  if (kind === 'date') {
    const rowDate = normalizeDateValue(String(rowValue));
    const queryDate = normalizeDateValue(queryValue);
    if (!rowDate || !queryDate) return null;
    return rowDate === queryDate ? 0 : rowDate < queryDate ? -1 : 1;
  }
  if (field === 'priority') {
    const rowRank = priorityRank(rowValue);
    const queryRank = priorityRank(queryValue);
    if (rowRank !== null && queryRank !== null) {
      return rowRank === queryRank ? 0 : rowRank < queryRank ? -1 : 1;
    }
  }
  if (field === 'status') {
    const rowChoice = findChoice('status', String(rowValue), context, true);
    const queryChoice = findChoice('status', queryValue, context, true);
    const left = rowChoice ? rowChoice.label : String(rowValue);
    const right = queryChoice ? queryChoice.label : queryValue;
    return compareTextValues(left, right);
  }
  return compareTextValues(String(rowValue), queryValue);
}

function compareTextValues(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

export function matchesOrderedOperator(
  operator: '<' | '>' | '<=' | '>=',
  comparison: number | null,
): boolean {
  if (comparison === null) return false;
  if (operator === '<') return comparison < 0;
  if (operator === '<=') return comparison <= 0;
  if (operator === '>') return comparison > 0;
  return comparison >= 0;
}
