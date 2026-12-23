import { dayFirst, readLocale } from './locale';

export const GENERAL = 'general';
export const TEXT = '@';
const MAX_DECIMALS = 30;

export type FormatKind = 'general' | 'number' | 'percent' | 'currency' | 'date' | 'time' | 'datetime' | 'text';

export function isGeneral(code: string | undefined): boolean {
  return !code || code.toLowerCase() === GENERAL;
}

export function dateCode(locale: string | undefined): string {
  return dayFirst(readLocale(locale)) ? 'dd/mm/yyyy' : 'm/d/yyyy';
}

export function toolbarFormats(locale: string | undefined) {
  const date = dateCode(locale);
  return {
    general: GENERAL,
    number: '#,##0.00',
    percent: '0.00%',
    usd: '$#,##0.00',
    eur: '€#,##0.00',
    gbp: '£#,##0.00',
    jpy: '¥#,##0',
    idr: '"Rp"#,##0',
    date,
    time: 'h:mm:ss',
    datetime: `${date} h:mm:ss`,
    text: TEXT,
  };
}

/** A piece of a format code: a single character that means something, a literal, or a `[...]` part. */
interface Token {
  source: string;
  type: 'raw' | 'literal' | 'bracket';
  body: string;
}

function tokenize(code: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const take = (type: Token['type'], end: number, body: string) => {
    tokens.push({ source: code.slice(at, end), type, body });
    at = end;
  };
  while (at < code.length) {
    const char = code[at];
    const close = char === '"' ? code.indexOf('"', at + 1) : char === '[' ? code.indexOf(']', at + 1) : -1;
    if (close >= 0) take(char === '"' ? 'literal' : 'bracket', close + 1, code.slice(at + 1, close));
    else if ('\\_*'.includes(char) && at + 1 < code.length) take('literal', at + 2, code[at + 1]);
    else take('raw', at + 1, char);
  }
  return tokens;
}

function sections(code: string): Token[][] {
  const all: Token[][] = [[]];
  for (const token of tokenize(code)) {
    if (token.type === 'raw' && token.body === ';') all.push([]);
    else all[all.length - 1].push(token);
  }
  return all;
}

const CURRENCY_SIGNS = /[$€£¥]/;

function isCurrencyToken(token: Token): boolean {
  if (token.type === 'literal') return CURRENCY_SIGNS.test(token.body) || /^\s*Rp\.?\s*$/.test(token.body);
  // [$-409] names only a locale; a sign between `$` and `-` is a currency.
  return token.type === 'bracket' && /^\$[^-]/.test(token.body);
}

export function kindOf(code: string | undefined): FormatKind {
  if (isGeneral(code)) return 'general';
  const first = sections(code as string)[0];
  let raw = first.filter((token) => token.type === 'raw').map((token) => token.body).join('');
  if (raw.trim().toLowerCase() === GENERAL) return 'general';
  if (/[0#?]E[+-]/i.test(raw)) return 'number';

  const elapsed = first.some((token) => token.type === 'bracket' && /^(h+|m+|s+)$/i.test(token.body));
  const halfDay = /am\/pm|a\/p/i.test(raw);
  raw = raw.replace(/am\/pm|a\/p/gi, '');
  const time = elapsed || halfDay || /[hs]/i.test(raw);
  // `m` is a month unless hours or seconds make it minutes.
  const date = /[yd]/i.test(raw) || (!time && /m/i.test(raw));
  if (date) return time ? 'datetime' : 'date';
  if (time) return 'time';
  if (CURRENCY_SIGNS.test(raw) || first.some(isCurrencyToken)) return 'currency';
  if (raw.includes('%')) return 'percent';
  if (/[0#?]/.test(raw)) return 'number';
  return raw.includes('@') ? 'text' : 'general';
}

const is = (token: Token | undefined, set: string): boolean => token?.type === 'raw' && set.includes(token.body);
const zero: Token = { source: '0', type: 'raw', body: '0' };
const point: Token = { source: '.', type: 'raw', body: '.' };

/** Adds (`step` 1) or removes (-1) one decimal of the number in one section of a code. */
function stepSection(tokens: Token[], step: 1 | -1): Token[] {
  const start = tokens.findIndex((token, at) => is(token, '0#?') || (is(token, '.') && is(tokens[at + 1], '0#?')));
  if (start < 0) return tokens;
  let end = start;
  while (is(tokens[end], '0#?,.')) end += 1;

  let dot = -1;
  let last = -1;
  let decimals = 0;
  for (let at = start; at < end; at += 1) {
    if (is(tokens[at], '.')) dot = at;
    if (!is(tokens[at], '0#?')) continue;
    last = at;
    if (dot >= 0) decimals += 1;
  }

  const next = [...tokens];
  if (step === 1) {
    if (decimals >= MAX_DECIMALS) return tokens;
    if (dot < 0) next.splice(last + 1, 0, point, zero);
    else next.splice(Math.max(dot, last) + 1, 0, zero);
  } else if (dot >= 0) {
    if (decimals <= 1) next.splice(dot, last > dot ? last - dot + 1 : 1);
    else next.splice(last, 1);
  }
  return next;
}

function stepDecimals(code: string, step: 1 | -1): string {
  const kind = kindOf(code);
  if (kind === 'general') return step === 1 ? '0.0' : '0';
  if (kind === 'date' || kind === 'time' || kind === 'datetime' || kind === 'text') return code;
  const all = sections(code);
  // A fraction such as `# ?/?` has no decimals to change.
  if (all.some((tokens) => tokens.some((token) => is(token, '/')) && tokens.some((token) => is(token, '?#')))) return code;
  return all.map((tokens) => stepSection(tokens, step).map((token) => token.source).join('')).join(';');
}

export function moreDecimals(code: string): string {
  return stepDecimals(code, 1);
}

export function fewerDecimals(code: string): string {
  return stepDecimals(code, -1);
}
