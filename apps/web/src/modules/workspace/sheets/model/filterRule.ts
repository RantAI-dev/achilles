// What the filter of a sheet may be (docs/sheets.md, "Filter"), as achilles-sheet-codec reads it: the
// one rule for what the mirror reads, what the actions write and what the demo server takes.
import { MAX_DATE_SERIAL } from '../calc/serialDate';
import type { FilterCondition } from './filterTypes';
import { MAX_FILTER_CONDITIONS, MAX_FILTER_TEXT_UTF16, MAX_FILTER_TEXTS, MAX_FILTER_TEXTS_UTF16 } from './limits';
import { isId } from './tokens';

/** The filter as a document holds it: ids, and conditions by column id. */
export interface StoredFilter {
  top: string;
  left: string;
  right: string;
  /** Without it the filter runs to the last row of the sheet. */
  bottom?: string;
  cols: Record<string, FilterCondition>;
}

const BARE = new Set(['empty', 'notEmpty']);
const TEXT = new Set(['contains', 'notContains', 'startsWith', 'endsWith', 'textIs']);
const NUMBER = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le']);
const BETWEEN = new Set(['between', 'notBetween']);
const DATE = new Set(['dateIs', 'dateBefore', 'dateAfter']);

const FILTER_KEYS = new Set(['top', 'left', 'right', 'bottom', 'cols']);
const CONDITION_KEYS = new Set(['hide', 'show', 'if']);
const TEST_KEYS = new Set(['is', 'value', 'to']);

/** A plain object, which a number, a list, bytes or a shared type are not. */
const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const onlyKeys = (map: Record<string, unknown>, known: ReadonlySet<string>) => Object.keys(map).every((key) => known.has(key));
const isIdText = (value: unknown): boolean => typeof value === 'string' && isId(value);

/** The texts of one filter so far, those of its lists and of its `if` together. */
interface Texts {
  count: number;
  units: number;
}

function takeText(text: unknown, texts: Texts): boolean {
  if (typeof text !== 'string' || text.length > MAX_FILTER_TEXT_UTF16) return false;
  texts.count += 1;
  texts.units += text.length;
  return texts.count <= MAX_FILTER_TEXTS && texts.units <= MAX_FILTER_TEXTS_UTF16;
}

function isList(list: unknown, texts: Texts): boolean {
  if (!Array.isArray(list) || list.length > MAX_FILTER_TEXTS) return false;
  return new Set(list).size === list.length && list.every((text) => takeText(text, texts));
}

function isTest(test: unknown, texts: Texts): boolean {
  if (!isMap(test) || !onlyKeys(test, TEST_KEYS)) return false;
  const { is, value, to } = test;
  if (typeof is !== 'string') return false;
  const operands = Object.keys(test).length - 1;
  if (BARE.has(is)) return operands === 0;
  if (TEXT.has(is)) return operands === 1 && value !== '' && takeText(value, texts);
  if (NUMBER.has(is)) return operands === 1 && Number.isFinite(value);
  if (BETWEEN.has(is)) return operands === 2 && Number.isFinite(value) && Number.isFinite(to);
  return DATE.has(is) && operands === 1 && Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_DATE_SERIAL;
}

/** One condition. `texts` counts on from the other conditions of the same filter. */
export function isCondition(condition: unknown, texts: Texts = { count: 0, units: 0 }): condition is FilterCondition {
  if (!isMap(condition) || !onlyKeys(condition, CONDITION_KEYS)) return false;
  const keys = Object.keys(condition);
  if (keys.length === 0 || ('hide' in condition && 'show' in condition)) return false;
  return keys.every((key) => (key === 'if' ? isTest(condition[key], texts) : isList(condition[key], texts)));
}

export function isFilter(filter: unknown): filter is StoredFilter {
  if (!isMap(filter) || !onlyKeys(filter, FILTER_KEYS)) return false;
  const { top, left, right, bottom, cols } = filter;
  if (![top, left, right].every(isIdText) || ('bottom' in filter && !isIdText(bottom)) || !isMap(cols)) return false;
  const columns = Object.entries(cols);
  if (columns.length > MAX_FILTER_CONDITIONS) return false;
  const texts: Texts = { count: 0, units: 0 };
  return columns.every(([col, condition]) => isId(col) && isCondition(condition, texts));
}
