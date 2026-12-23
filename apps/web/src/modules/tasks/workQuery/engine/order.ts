import { fieldKind } from '../contract';
import type { Field, FieldKind, Ordering, QueryContext, QueryRow, RowValue } from '../contract';
import { isoToEpochDay, normalizeDateValue } from './dates';
import { statusRank } from './fields';
import {
  isEmptyRowValue,
  parseBooleanValue,
  priorityRank,
  rowScalars,
  toFiniteNumber,
} from './values';

export type SortValue =
  | { missing: true }
  | { missing: false; kind: 'number'; value: number }
  | { missing: false; kind: 'text'; value: string };

export const MISSING_SORT: SortValue = { missing: true };

export function numberSort(value: number): SortValue {
  return { missing: false, kind: 'number', value };
}

export function textSort(value: string): SortValue {
  return { missing: false, kind: 'text', value };
}

export function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export function compareSortValues(a: SortValue, b: SortValue): number {
  if (a.missing || b.missing) return a.missing && b.missing ? 0 : a.missing ? 1 : -1;
  if (a.kind === 'number' && b.kind === 'number') {
    return a.value === b.value ? 0 : a.value < b.value ? -1 : 1;
  }
  if (a.kind === 'text' && b.kind === 'text') return compareText(a.value, b.value);
  const left = a.kind === 'number' ? String(a.value) : a.value;
  const right = b.kind === 'number' ? String(b.value) : b.value;
  return compareText(left, right);
}

export function getSortValue(field: Field, raw: RowValue | undefined, kind: FieldKind): SortValue {
  if (isEmptyRowValue(raw)) return MISSING_SORT;
  const elements = rowScalars(raw);
  if (!elements.length) return MISSING_SORT;
  if (field === 'blocked') {
    const parsed = parseBooleanValue(elements[0] as string | number);
    return parsed === null ? MISSING_SORT : numberSort(parsed ? 1 : 0);
  }
  if (field === 'priority') {
    const rank = priorityRank(elements[0] as string | number);
    return numberSort(rank ?? 0);
  }
  if (kind === 'number') {
    for (const element of elements) {
      const numeric = toFiniteNumber(element);
      if (numeric !== null) return numberSort(numeric);
    }
    return MISSING_SORT;
  }
  if (kind === 'date') {
    for (const element of elements) {
      const date = normalizeDateValue(String(element));
      if (!date) continue;
      const day = isoToEpochDay(date);
      if (day !== null) return numberSort(day);
    }
    return MISSING_SORT;
  }
  if (elements.length === 1) return textSort(String(elements[0]));
  return textSort(elements.map(String).join(', '));
}

export function sortRows(rows: QueryRow[], order: Ordering[], context: QueryContext): QueryRow[] {
  if (!order.length) return rows;
  const labels = order.map(({ field }) => {
    if (fieldKind(field, context) !== 'choice' || ['blocked', 'priority'].includes(field)) return null;
    return new Map(context.options[field]?.map(({ value, label }) => [value, label]));
  });
  const decorated = rows.map((row, index) => ({
    row,
    index,
    keys: order.map(({ field }, i) => {
      const raw = row.values?.[field];
      if (field === 'status' && !isEmptyRowValue(raw)) {
        return numberSort(statusRank(String(rowScalars(raw)[0]), context));
      }
      const names = labels[i];
      const display = (value: string) => names?.get(value) ?? value;
      const value = !names ? raw : Array.isArray(raw) ? raw.map(display) : typeof raw === 'string' ? display(raw) : raw;
      return getSortValue(field, value, fieldKind(field, context));
    }),
  }));
  decorated.sort((left, right) => {
    for (let i = 0; i < order.length; i += 1) {
      const ordering = order[i] as Ordering;
      const a = left.keys[i] as SortValue;
      const b = right.keys[i] as SortValue;
      if (a.missing || b.missing) {
        if (a.missing && b.missing) continue;
        return a.missing ? 1 : -1;
      }
      let comparison = compareSortValues(a, b);
      if (ordering.direction === 'desc') comparison = -comparison;
      if (comparison !== 0) return comparison;
    }
    return left.index - right.index;
  });
  return decorated.map((entry) => entry.row);
}
