// The stored form of a formula: every reference is a token of ids between backticks, outside
// `"..."` strings. The server checks the same form and refuses an update that breaks it.
import { MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16, MAX_REF_COL, MAX_REF_ROW } from './limits';

/** `[$](id|#n)` */
export interface Coord {
  absolute: boolean;
  /** An id of a row or column, or the fixed 1-based position of `#n`. */
  at: string | number;
}

export interface Corner {
  row: Coord;
  col: Coord;
}

export type Reference =
  | { shape: 'cell'; first: Corner }
  | { shape: 'range'; first: Corner; last: Corner }
  | { shape: 'cols'; first: Coord; last: Coord }
  | { shape: 'rows'; first: Coord; last: Coord };

export interface Token {
  /** Both backticks included. */
  start: number;
  end: number;
  /** The sheet id before `!`; null is the formula's own sheet. */
  sheet: string | null;
  reference: Reference;
}

export type Scanned = { tokens: Token[] } | { error: 'formula' | 'formulaLength' };

const ID = /^[A-Za-z0-9_-]{1,16}$/;
export const isId = (text: string): boolean => ID.test(text);

/** The row id and column id of a `row:col` key, null when it is not one. */
export function splitKey(key: string): [row: string, col: string] | null {
  const [row, col, more] = key.split(':');
  return col !== undefined && more === undefined && isId(row) && isId(col) ? [row, col] : null;
}

function coord(text: string, max: number): Coord | null {
  const absolute = text.startsWith('$');
  const rest = absolute ? text.slice(1) : text;
  if (rest.startsWith('#')) {
    const digits = rest.slice(1);
    return /^[1-9][0-9]*$/.test(digits) && Number(digits) <= max ? { absolute, at: Number(digits) } : null;
  }
  return isId(rest) ? { absolute, at: rest } : null;
}

function corner(row: string, col: string): Corner | null {
  const first = coord(row, MAX_REF_ROW);
  const second = coord(col, MAX_REF_COL);
  return first && second ? { row: first, col: second } : null;
}

function reference(body: string): Reference | null {
  const [first, last, more] = body.split(':');
  if (more !== undefined) return null;
  const pair = (text: string): [string, string] | null => {
    const parts = text.split(',');
    return parts.length === 2 ? [parts[0], parts[1]] : null;
  };
  const a = pair(first);
  if (!a) return null;
  if (last === undefined) {
    const cell = corner(a[0], a[1]);
    return cell ? { shape: 'cell', first: cell } : null;
  }
  const b = pair(last);
  if (!b) return null;
  if (a[0] === '' && b[0] === '') {
    const from = coord(a[1], MAX_REF_COL);
    const to = coord(b[1], MAX_REF_COL);
    return from && to ? { shape: 'cols', first: from, last: to } : null;
  }
  if (a[1] === '' && b[1] === '') {
    const from = coord(a[0], MAX_REF_ROW);
    const to = coord(b[0], MAX_REF_ROW);
    return from && to ? { shape: 'rows', first: from, last: to } : null;
  }
  const from = corner(a[0], a[1]);
  const to = corner(b[0], b[1]);
  return from && to ? { shape: 'range', first: from, last: to } : null;
}

function token(body: string): Pick<Token, 'sheet' | 'reference'> | null {
  const bang = body.indexOf('!');
  const sheet = bang < 0 ? null : body.slice(0, bang);
  if (sheet !== null && !isId(sheet)) return null;
  const found = reference(body.slice(bang + 1));
  return found ? { sheet, reference: found } : null;
}

/** The reference tokens of a formula, in order, or why the text is not a stored formula. */
export function scanFormula(formula: string): Scanned {
  if (!formula.startsWith('=')) return { error: 'formula' };
  if (formula.length > MAX_FORMULA_UTF16) return { error: 'formulaLength' };
  const tokens: Token[] = [];
  let inString = false;
  let depth = 0;
  let open = -1;
  for (let at = 0; at < formula.length; at += 1) {
    const char = formula[at];
    if (char !== '\n' && char !== '\t' && /\p{Cc}/u.test(char)) return { error: 'formula' };
    if (open >= 0) {
      if (char !== '`') continue;
      const found = token(formula.slice(open + 1, at));
      if (!found) return { error: 'formula' };
      tokens.push({ start: open, end: at + 1, ...found });
      open = -1;
    } else if (inString) {
      // A doubled quote closes and opens again.
      inString = char !== '"';
    } else if (char === '"') inString = true;
    else if (char === '`') open = at;
    else if (char === '(' || char === '{') {
      depth += 1;
      if (depth > MAX_FORMULA_DEPTH) return { error: 'formula' };
    } else if (char === ')' || char === '}') {
      depth -= 1;
      if (depth < 0) return { error: 'formula' };
    }
  }
  return open >= 0 ? { error: 'formula' } : { tokens };
}

const coordText = (value: Coord): string =>
  `${value.absolute ? '$' : ''}${typeof value.at === 'number' ? `#${value.at}` : value.at}`;
const cornerText = (value: Corner): string => `${coordText(value.row)},${coordText(value.col)}`;

export function writeToken(sheet: string | null, ref: Reference): string {
  const body =
    ref.shape === 'cell'
      ? cornerText(ref.first)
      : ref.shape === 'range'
        ? `${cornerText(ref.first)}:${cornerText(ref.last)}`
        : ref.shape === 'cols'
          ? `,${coordText(ref.first)}:,${coordText(ref.last)}`
          : `${coordText(ref.first)},:${coordText(ref.last)},`;
  return `\`${sheet === null ? '' : `${sheet}!`}${body}\``;
}

/** The formula with each token replaced by what `change` gives for it. */
export function mapTokens(formula: string, change: (token: Token) => string): string {
  const scanned = scanFormula(formula);
  if (!('tokens' in scanned)) return formula;
  let out = '';
  let done = 0;
  for (const found of scanned.tokens) {
    out += formula.slice(done, found.start) + change(found);
    done = found.end;
  }
  return out + formula.slice(done);
}
