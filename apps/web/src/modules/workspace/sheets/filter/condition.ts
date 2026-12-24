/** The conditions the menu offers, and how what a person types into their fields is read. */
import { readLocale, decimalSign } from '../calc/locale';
import { parseDate, type Today } from '../calc/parseDate';
import { parseNumber } from '../calc/parseNumber';
import { serialToDate } from '../calc/serialDate';
import type { FilterTest } from '../model/filterTypes';
import { MAX_FILTER_TEXT_UTF16 } from '../model/limits';

export type Choice = 'none' | FilterTest['is'];

const BARE = ['empty', 'notEmpty'] as const;
const TEXT = ['contains', 'notContains', 'startsWith', 'endsWith', 'textIs'] as const;
const NUMBER = ['eq', 'ne', 'gt', 'ge', 'lt', 'le'] as const;
const BETWEEN = ['between', 'notBetween'] as const;
const DATE = ['dateIs', 'dateBefore', 'dateAfter'] as const;

const among = <T extends Choice>(list: readonly T[], choice: Choice): choice is T => (list as readonly Choice[]).includes(choice);

export const LABELS: Record<Choice, string> = {
  none: 'None',
  empty: 'Is empty',
  notEmpty: 'Is not empty',
  contains: 'Text contains',
  notContains: 'Text does not contain',
  startsWith: 'Text starts with',
  endsWith: 'Text ends with',
  textIs: 'Text is exactly',
  eq: 'Equal to',
  ne: 'Not equal to',
  gt: 'Greater than',
  ge: 'Greater than or equal to',
  lt: 'Less than',
  le: 'Less than or equal to',
  between: 'Is between',
  notBetween: 'Is not between',
  dateIs: 'Date is',
  dateBefore: 'Date is before',
  dateAfter: 'Date is after',
};

export const GROUPS: readonly (readonly Choice[])[] = [['none', ...BARE], TEXT, [...NUMBER, ...BETWEEN], DATE];

/** The names of the fields a condition takes. */
export function fieldsOf(choice: Choice): string[] {
  if (choice === 'none' || among(BARE, choice)) return [];
  if (among(BETWEEN, choice)) return ['Value', 'And'];
  return among(DATE, choice) ? ['Date'] : ['Value'];
}

/** What the fields hold for a condition there already is, written so that they read it back. */
export function fieldsFrom(test: FilterTest | undefined, locale: string | undefined): [string, string] {
  if (!test || !('value' in test)) return ['', ''];
  if (typeof test.value === 'string') return [test.value, ''];
  const number = (value: number) => String(value).replace('.', decimalSign(readLocale(locale)));
  if (among(DATE, test.is)) {
    const { year, month, day } = serialToDate(test.value);
    const two = (part: number) => String(part).padStart(2, '0');
    return [`${year}-${two(month)}-${two(day)}`, ''];
  }
  return [number(test.value), 'to' in test ? number(test.to) : ''];
}

export type Read = { test?: FilterTest } | { problem: string; field: number };

/** Numbers and dates are read as cells read them, in the workbook's locale. */
export function readTest(choice: Choice, fields: readonly string[], locale: string | undefined, today: Today): Read {
  if (choice === 'none') return {};
  if (among(BARE, choice)) return { test: { is: choice } };
  const [first, second] = fields;
  if (among(TEXT, choice)) {
    if (first === '') return { problem: 'Type a text', field: 0 };
    if (first.length > MAX_FILTER_TEXT_UTF16) return { problem: 'This text is too long', field: 0 };
    return { test: { is: choice, value: first } };
  }
  if (among(DATE, choice)) {
    const found = parseDate(first.trim(), readLocale(locale), today);
    // A time alone is less than the first day there is.
    return found && found.value >= 1 ? { test: { is: choice, value: Math.floor(found.value) } } : { problem: 'Type a date', field: 0 };
  }
  const number = (text: string) => parseNumber(text.trim(), readLocale(locale))?.value;
  const value = number(first);
  if (value === undefined) return { problem: 'Type a number', field: 0 };
  if (among(NUMBER, choice)) return { test: { is: choice, value } };
  const to = number(second);
  return to === undefined ? { problem: 'Type a number', field: 1 } : { test: { is: choice, value, to } };
}
