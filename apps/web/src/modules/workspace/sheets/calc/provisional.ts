import { decimalSign, readLocale } from './locale';
import type { CalcValue, StoredCell } from './types';

export type PlainCell = number | boolean | string;

export function isPlain(cell: StoredCell): cell is PlainCell {
  return typeof cell !== 'object' && !(typeof cell === 'string' && cell.startsWith('='));
}

/** Significant digits the general format shows. */
const GENERAL_DIGITS = 11;

function generalNumber(value: number, locale: string | undefined): string {
  const whole = Number.isInteger(value) && Math.abs(value) < 1e15;
  const rounded = whole ? value : Number(value.toPrecision(GENERAL_DIGITS));
  const text = Math.abs(rounded) < 1e15 ? String(rounded) : rounded.toExponential();
  return text.replace('e', 'E').replace('.', decimalSign(readLocale(locale)));
}

/** What a plain cell shows until the engine's formatted value arrives. */
export function provisionalValue(cell: PlainCell, locale: string | undefined): CalcValue {
  if (typeof cell === 'number') return { value: cell, text: generalNumber(cell, locale) };
  if (typeof cell === 'boolean') return { value: cell, text: cell ? 'TRUE' : 'FALSE' };
  const text = cell.startsWith("'") ? cell.slice(1) : cell;
  return { value: text, text };
}
