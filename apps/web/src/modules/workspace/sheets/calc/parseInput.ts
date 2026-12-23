import { readLocale } from './locale';
import { isGeneral, TEXT } from './numberFormats';
import { parseDate, type Today } from './parseDate';
import { parseNumber } from './parseNumber';

export type ParsedInput =
  | { kind: 'empty' }
  | { kind: 'formula'; text: string }
  | { kind: 'value'; value: number | boolean | string; numFmt?: string };

export interface InputContext {
  /** The workbook's. */
  locale?: string;
  /** The cell's. */
  numFmt?: string;
  /** Without it, a day and a month without a year stay text. */
  today?: Today;
}

/**
 * A formula that Excel takes without `=`: a sign before a bracket, a quoted sheet name, a function
 * call or a cell reference that ends there or goes on with an operator.
 */
const SIGNED_FORMULA = /^[+-](?:\(|'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_.]*\(|\$?[A-Za-z]{1,3}\$?\d{1,7}(?=\s*(?:$|[-+*/^&=<>:%])))/;

const literal = (value: string): ParsedInput => ({ kind: 'value', value });

/** What the text a person typed into a cell means, as Google Sheets and Excel read it. */
export function parseInput(text: string, { locale, numFmt, today }: InputContext): ParsedInput {
  if (text === '') return { kind: 'empty' };
  if (numFmt === TEXT) return literal(text);
  if (text.startsWith("'")) return literal(text.slice(1));
  if (text.startsWith('=') && text.length > 1) return { kind: 'formula', text };

  const trimmed = text.trim();
  if (/^(true|false)$/i.test(trimmed)) return { kind: 'value', value: trimmed.toLowerCase() === 'true' };
  const read = readLocale(locale);
  const parsed = parseNumber(trimmed, read) ?? parseDate(trimmed, read, today);
  // Only what is no number or date: `+Rp5000` is money, not the cell RP5000.
  if (!parsed) return SIGNED_FORMULA.test(text) ? { kind: 'formula', text: `=${text}` } : literal(text);
  return parsed.numFmt && isGeneral(numFmt)
    ? { kind: 'value', value: parsed.value, numFmt: parsed.numFmt }
    : { kind: 'value', value: parsed.value };
}

/** The stored form of a literal text, which `'` keeps from being read as a formula or an escape. */
export function toStoredText(value: string): string {
  return value.startsWith('=') || value.startsWith("'") ? `'${value}` : value;
}
