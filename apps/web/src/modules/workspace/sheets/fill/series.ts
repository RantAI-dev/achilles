/**
 * What one line of a fill holds beyond its source. Places are counted from the first source cell:
 * `n` and on lie after a source of `n` cells, -1 and down before it.
 */
import { readLocale } from '../calc/locale';
import { kindOf } from '../calc/numberFormats';
import { toStoredText } from '../calc/parseInput';
import { dateToSerial, MAX_DATE_SERIAL, serialToDate } from '../calc/serialDate';
import type { StoredCell } from '../calc/types';
import { isWord, wordLists, type WordList } from './words';

export interface SourceCell {
  stored?: StoredCell;
  numFmt?: string;
}

/**
 * `copy` repeats the source. `series` goes on with it, one date too. `count` is a drag with Ctrl: it
 * also counts one number or time up, and copies one date.
 */
export type SeriesMode = 'copy' | 'series' | 'count';

export interface Filled {
  /** The source cell the place takes after. */
  from: number;
  /** In the stored form; left out, the source cell is copied. */
  value?: number | string;
}

/** The value of the `k`th cell of a run, counted through all its repeats. */
type Line = (k: number) => number | string | undefined;

type Item =
  | { kind: 'number' | 'date' | 'time'; value: number }
  | { kind: 'text'; prefix: string; digits: string }
  | { kind: 'word'; text: string; lists: WordList[] }
  | { kind: 'other' };

interface Run {
  start: number;
  items: Item[];
  /** The lists of names that hold all words of the run. */
  lists: WordList[];
}

/** A longer number at the end of a text is no counter, and the text is repeated. */
const MAX_DIGITS = 64;

function lastDigits(text: string): string {
  let from = text.length;
  while (from > 0 && text[from - 1] >= '0' && text[from - 1] <= '9') from -= 1;
  return text.slice(from);
}

function itemOf({ stored, numFmt }: SourceCell, lists: readonly WordList[]): Item {
  if (typeof stored === 'number') {
    const format = kindOf(numFmt);
    return { kind: format === 'datetime' ? 'date' : format === 'date' || format === 'time' ? format : 'number', value: stored };
  }
  if (typeof stored !== 'string' || stored.startsWith('=')) return { kind: 'other' };
  const text = stored.startsWith("'") ? stored.slice(1) : stored;
  const digits = lastDigits(text);
  if (digits.length > MAX_DIGITS) return { kind: 'other' };
  if (digits) return { kind: 'text', prefix: text.slice(0, -digits.length), digits };
  const found = lists.filter((list) => isWord(list, text));
  return found.length ? { kind: 'word', text, lists: found } : { kind: 'other' };
}

function runsOf(items: readonly Item[]): Run[] {
  const runs: Run[] = [];
  items.forEach((item, at) => {
    const run = runs[runs.length - 1];
    const last = run?.items[run.items.length - 1];
    const lists = item.kind === 'word' ? item.lists : [];
    const shared = run?.lists.filter((list) => lists.includes(list)) ?? [];
    const joins =
      last &&
      last.kind === item.kind &&
      (item.kind !== 'text' || item.prefix === (last as typeof item).prefix) &&
      (item.kind !== 'word' || shared.length > 0);
    if (!joins) return void runs.push({ start: at, items: [item], lists });
    run.items.push(item);
    run.lists = shared;
  });
  return runs;
}

const decimalsOf = (value: number): number => {
  const [mantissa, exponent] = value.toExponential().split('e');
  return Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - Number(exponent));
};

/** The step when it is the same all along, else the straight line that fits best. */
function straight(values: readonly number[]): (k: number) => number {
  const count = values.length;
  const first = values[0];
  const step = (values[count - 1] - first) / (count - 1);
  const slack = Math.max(...values.map(Math.abs)) * 4 * Number.EPSILON + Math.abs(step) * 1e-9;
  if (values.every((value, i) => i === 0 || Math.abs(value - values[i - 1] - step) <= slack)) {
    const decimals = Math.min(100, Math.max(...values.map(decimalsOf)));
    // Cut to the decimals of the source, so that 0.1 and 0.2 give 0.3.
    return (k) => Number((first + step * k).toFixed(decimals));
  }
  const middle = (count - 1) / 2;
  const mean = values.reduce((sum, value) => sum + value, 0) / count;
  let over = 0;
  let under = 0;
  values.forEach((value, i) => {
    over += (i - middle) * (value - mean);
    under += (i - middle) ** 2;
  });
  const slope = over / under;
  return (k) => Number((mean + slope * (k - middle)).toPrecision(15));
}

const daysIn = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Dates a whole number of months apart, on the same day or each at the end of a shorter month. */
function byMonths(values: readonly number[]): Line | null {
  if (values.some((value) => value < 1 || value >= MAX_DATE_SERIAL + 1)) return null;
  const time = values[0] - Math.floor(values[0]);
  const dates = values.map((value) => serialToDate(Math.floor(value)));
  const day = Math.max(...dates.map((date) => date.day));
  const months = dates.map((date) => date.year * 12 + date.month - 1);
  const step = months[1] - months[0];
  const fits = dates.every(
    (date, i) =>
      date.day === Math.min(day, daysIn(date.year, date.month)) &&
      Math.abs(values[i] - Math.floor(values[i]) - time) < 1e-9 &&
      (i === 0 || months[i] - months[i - 1] === step),
  );
  if (!step || !fits) return null;
  return (k) => {
    const total = months[0] + step * k;
    const year = Math.floor(total / 12);
    const month = total - year * 12 + 1;
    const serial = dateToSerial(year, month, Math.min(day, daysIn(year, month)));
    return serial === null ? undefined : serial + time;
  };
}

function dates(values: readonly number[]): Line {
  const months = byMonths(values);
  if (months) return months;
  const days = straight(values);
  const whole = values.every(Number.isInteger);
  return (k) => (whole ? Math.round(days(k)) : days(k));
}

const wrap = (value: number, size: number): number => ((value % size) + size) % size;

/** The step round a list of `size`, or null when it is not the same all along. */
function roundStep(places: readonly number[], size: number): number | null {
  if (places.length === 1) return 1;
  const step = wrap(places[1] - places[0], size);
  return places.every((place, i) => i === 0 || wrap(place - places[i - 1], size) === step) ? step : null;
}

function numberedTexts(items: Extract<Item, { kind: 'text' }>[]): Line | null {
  const { prefix } = items[0];
  const width = Math.max(0, ...items.map(({ digits }) => (digits.length > 1 && digits.startsWith('0') ? digits.length : 0)));
  const written = (value: bigint) => {
    const digits = String(value < 0n ? -value : value).padStart(width, '0');
    return toStoredText(`${prefix}${value < 0n ? '-' : ''}${digits}`);
  };
  const values = items.map(({ digits }) => BigInt(digits));
  if (/^q$/i.test(prefix) && items.every(({ digits }) => /^[1-4]$/.test(digits))) {
    const places = values.map((value) => Number(value) - 1);
    const step = roundStep(places, 4);
    return step === null ? null : (k) => written(BigInt(wrap(places[0] + step * k, 4) + 1));
  }
  const step = values.length === 1 ? 1n : values[1] - values[0];
  const even = values.every((value, i) => i === 0 || value - values[i - 1] === step);
  return even ? (k) => written(values[0] + step * BigInt(k)) : null;
}

/** As the source cell writes it: all capitals, all small, or as the list has it. */
function cased(word: string, like: string): string {
  if (like === like.toLowerCase()) return word.toLowerCase();
  return like === like.toUpperCase() ? word.toUpperCase() : word;
}

function words(run: Run): Line | null {
  const [list] = run.lists;
  const texts = run.items.map((item) => (item as Extract<Item, { kind: 'word' }>).text);
  const places = texts.map((text) => list.findIndex((word) => word.toLowerCase() === text.toLowerCase()));
  const step = roundStep(places, list.length);
  if (step === null) return null;
  return (k) => cased(list[wrap(places[0] + step * k, list.length)], texts[wrap(k, texts.length)]);
}

/** Null when the run is repeated as it stands. */
function lineOf(run: Run, mode: SeriesMode): Line | null {
  const [first] = run.items;
  if (mode === 'copy' || first.kind === 'other') return null;
  if (first.kind === 'word') return words(run);
  if (first.kind === 'text') return numberedTexts(run.items as Extract<Item, { kind: 'text' }>[]);
  const values = run.items.map((item) => (item as Extract<Item, { value: number }>).value);
  // A time counts by the hour.
  const step = first.kind === 'time' ? 1 / 24 : 1;
  // As in Excel and Google Sheets, Ctrl turns one value round: a date counts without it.
  if (values.length === 1 && (mode === 'count') === (first.kind === 'date')) return null;
  if (first.kind !== 'date') return values.length === 1 ? (k) => values[0] + step * k : straight(values);
  const line = values.length === 1 ? (k: number) => values[0] + k : dates(values);
  return (k) => {
    const value = line(k);
    // Past the last date the source is repeated.
    return typeof value === 'number' && value >= MAX_DATE_SERIAL + 1 ? undefined : value;
  };
}

export function seriesOf(cells: readonly SourceCell[], { locale, mode }: { locale?: string; mode: SeriesMode }): (place: number) => Filled {
  const lists = wordLists(readLocale(locale));
  const lines = runsOf(cells.map((cell) => itemOf(cell, lists))).flatMap((run) => {
    const line = lineOf(run, mode);
    return run.items.map((_, i) => ({ line, at: i, length: run.items.length }));
  });
  return (place) => {
    const from = wrap(place, cells.length);
    const { line, at, length } = lines[from];
    const value = line?.(Math.floor(place / cells.length) * length + at);
    const holds = typeof value === 'number' ? Number.isFinite(value) : value !== undefined;
    // `-0` reads as 0 everywhere but in an equality.
    return holds ? { from, value: value === 0 ? 0 : value } : { from };
  };
}
