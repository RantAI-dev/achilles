import { decimalSign, groupSign, type Locale } from './locale';

/** Excel and Sheets keep no more, so a longer whole number would lose digits. */
export const MAX_DIGITS = 15;

export interface Parsed {
  value: number;
  /** The format the text shows, if it shows one. */
  numFmt?: string;
}

function currencyCode(sign: string, number: string, after: boolean): string {
  const symbol = /^rp/i.test(sign) ? '"Rp"' : sign;
  return after ? `${number} ${symbol}` : `${symbol}${number}`;
}

const PATTERNS = new Map<Locale, RegExp>();

function digitsPattern(locale: Locale): RegExp {
  let pattern = PATTERNS.get(locale);
  if (!pattern) {
    const group = `\\${groupSign(locale)}`;
    const decimal = `\\${decimalSign(locale)}`;
    pattern = new RegExp(`^(?:(\\d{1,3}(?:${group}\\d{3})+|\\d+)(?:${decimal}(\\d*))?|${decimal}(\\d+))(?:[eE]([+-]?\\d+))?$`);
    PATTERNS.set(locale, pattern);
  }
  return pattern;
}

/** A number, percent or amount of money as a person types it; `text` is trimmed. */
export function parseNumber(text: string, locale: Locale): Parsed | null {
  let rest = text;
  let sign = '';
  const takeSign = () => {
    const bracketed = /^\((.*)\)$/.exec(rest);
    const found = bracketed ? '-' : rest[0] === '-' || rest[0] === '+' ? rest[0] : '';
    if (!found || sign) return;
    sign = found;
    rest = (bracketed ? bracketed[1] : rest.slice(1)).trim();
  };

  takeSign();
  const before = /^(rp\.?|[$€£¥])\s*/i.exec(rest);
  // Not a regular expression: one that looks for spaces before the end is slow on a long text.
  const after = !before && rest.endsWith('€');
  const currency = before?.[1] ?? (after ? '€' : undefined);
  if (before) rest = rest.slice(before[0].length);
  if (after) rest = rest.slice(0, -1).trimEnd();
  takeSign();
  const percent = !currency && rest.endsWith('%');
  if (percent) rest = rest.slice(0, -1).trimEnd();

  const match = digitsPattern(locale).exec(rest);
  if (!match) return null;
  const [, grouped = '', decimals, bare, exponent] = match;
  const whole = grouped.split(groupSign(locale)).join('');
  const fraction = decimals || bare || '';
  // `00123` is a code, not a number, and a long one is an id.
  if (/^0\d/.test(whole)) return null;
  if (!fraction && exponent === undefined && whole.length > MAX_DIGITS) return null;

  // The percent moves the exponent, so no digit is lost to a division.
  const size = Number(`${whole || '0'}.${fraction || '0'}e${Number(exponent ?? 0) - (percent ? 2 : 0)}`);
  if (!Number.isFinite(size)) return null;
  const value = sign === '-' && size !== 0 ? -size : size;

  const number = fraction ? '#,##0.00' : '#,##0';
  if (currency) return { value, numFmt: currencyCode(currency, number, after) };
  if (percent) return { value, numFmt: fraction ? '0.00%' : '0%' };
  if (exponent !== undefined) return { value, numFmt: '0.00E+00' };
  return grouped.length > whole.length ? { value, numFmt: number } : { value };
}
