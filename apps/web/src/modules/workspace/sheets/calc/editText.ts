import { dayFirst, decimalSign, readLocale, type Locale } from './locale';
import { kindOf, TEXT } from './numberFormats';
import { DAY_SECONDS, parseDate } from './parseDate';
import { parseInput } from './parseInput';
import { MAX_DIGITS } from './parseNumber';
import { MAX_DATE_SERIAL, serialToDate } from './serialDate';
import type { StoredCell } from './types';

/** A smaller number is shown with an exponent, not with a row of zeros. */
const SMALLEST_EXPONENT = -20;
const MAX_SECOND_DECIMALS = 11;
/** A leap year, so a text that is a day and month in any year is quoted. */
const ANY_YEAR = { year: 2000, month: 1, day: 1 };

/** `value` times ten to `shift`, digit for digit, in a form that reads back as a number. */
function numberText(value: number, shift: number, locale: Locale): string {
  if (value === 0) return '0';
  const [mantissa, power] = Math.abs(value).toExponential().split('e');
  const digits = mantissa.replace('.', '');
  const exponent = Number(power) + shift;
  let text: string;
  if (exponent < SMALLEST_EXPONENT) text = `${mantissa}E${exponent}`;
  else if (exponent < 0) text = `0.${'0'.repeat(-exponent - 1)}${digits}`;
  else if (digits.length > exponent + 1) text = `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
  // A long whole number without an exponent would be read as an id.
  else if (exponent + 1 > MAX_DIGITS) text = `${mantissa}E+${exponent}`;
  else text = digits.padEnd(exponent + 1, '0');
  return (value < 0 ? '-' : '') + text.replace('.', decimalSign(locale));
}

const two = (part: number) => String(part).padStart(2, '0');

function dayText(serial: number, locale: Locale): string {
  const { year, month, day } = serialToDate(serial);
  return dayFirst(locale) ? `${two(day)}/${two(month)}/${year}` : `${month}/${day}/${year}`;
}

function clockText(fraction: number, decimals: number): string | null {
  const scale = 10 ** decimals;
  const units = Math.round(fraction * DAY_SECONDS * scale);
  if (units >= DAY_SECONDS * scale) return null;
  const whole = Math.floor(units / scale);
  const rest = decimals ? `.${String(units % scale).padStart(decimals, '0')}` : '';
  return `${Math.floor(whole / 3600)}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}${rest}`;
}

/** The date, time or both of a serial, or `null` when no such text reads back as the same number. */
function dateText(value: number, kind: 'date' | 'time' | 'datetime', locale: Locale): string | null {
  const day = Math.floor(value);
  const fraction = value - day;
  const timeOnly = kind === 'time' && day === 0;
  if (value < 0 || day > MAX_DATE_SERIAL || (!timeOnly && day < 1)) return null;
  const date = timeOnly ? '' : dayText(day, locale);
  if (!timeOnly && fraction === 0 && kind !== 'datetime') return date;
  for (let decimals = 0; decimals <= MAX_SECOND_DECIMALS; decimals += 1) {
    const clock = clockText(fraction, decimals);
    const text = date && clock ? `${date} ${clock}` : clock;
    if (text && parseDate(text, locale)?.value === value) return text;
  }
  return null;
}

/** What the editor of a cell shows for its stored value. */
export function editText(stored: StoredCell, numFmt: string | undefined, locale: string | undefined): string {
  if (typeof stored === 'object') return stored.f;
  if (typeof stored === 'boolean') return stored ? 'TRUE' : 'FALSE';
  const read = readLocale(locale);
  if (typeof stored === 'number') {
    const kind = kindOf(numFmt);
    if (kind === 'percent') return `${numberText(stored, 2, read)}%`;
    const date = kind === 'date' || kind === 'time' || kind === 'datetime' ? dateText(stored, kind, read) : null;
    return date ?? numberText(stored, 0, read);
  }
  if (stored.startsWith('=')) return stored;
  const text = stored.startsWith("'") ? stored.slice(1) : stored;
  if (numFmt === TEXT) return text;
  const again = parseInput(text, { locale, numFmt, today: ANY_YEAR });
  return again.kind === 'value' && again.value === text ? text : `'${text}`;
}
