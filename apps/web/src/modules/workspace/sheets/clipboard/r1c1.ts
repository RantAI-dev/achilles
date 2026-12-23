import type { ClipCell } from './types';

/** The address space of an A1 reference, docs/sheets.md "Formulas". */
const LAST_ROW = 1_048_576;
const LAST_COL = 16_384;

interface Part { at: number; absolute: boolean }
/** One end of a reference: a cell, a whole row or a whole column. */
interface End { row?: Part; col?: Part; bracket: boolean }

const END = /^(?:R(\[-?\d{1,7}\]|\d{1,7})?)?(?:C(\[-?\d{1,7}\]|\d{1,7})?)?$/;
/** Strings, quoted sheet names, names and references, and everything between them. */
const PIECE = /"(?:[^"]|"")*"?|'(?:[^']|'')*'?|(?:[\p{L}\p{N}_.\\]|\[-?\d*\])+|[^"'\p{L}\p{N}_.\\[]+|\[/gu;

function part(written: string | undefined, own: number): Part {
  if (written === undefined) return { at: own, absolute: false };
  if (written.startsWith('[')) return { at: own + Number(written.slice(1, -1)), absolute: false };
  return { at: Number(written), absolute: true };
}

function end(token: string | undefined, row: number, col: number): End | null {
  const match = token ? END.exec(token) : null;
  if (!match) return null;
  return {
    row: token?.startsWith('R') ? part(match[1], row) : undefined,
    col: token?.includes('C') ? part(match[2], col) : undefined,
    bracket: token?.includes('[') ?? false,
  };
}

function letters(col: number): string {
  let out = '';
  for (let rest = col; rest > 0; rest = Math.floor((rest - 1) / 26)) out = String.fromCharCode(65 + ((rest - 1) % 26)) + out;
  return out;
}

function a1({ row, col }: End): string | null {
  if (row && (row.at < 1 || row.at > LAST_ROW)) return null;
  if (col && (col.at < 1 || col.at > LAST_COL)) return null;
  const column = col ? `${col.absolute ? '$' : ''}${letters(col.at)}` : '';
  return `${column}${row ? `${row.absolute ? '$' : ''}${row.at}` : ''}`;
}

const isWhole = (e: End) => !e.row || !e.col;
const sameShape = (a: End, b: End) => !a.row === !b.row && !a.col === !b.col;

/** The formula of `cell` as A1 text where the cell stands at `row` and `col`. */
export function formulaAt({ r1c1 }: Pick<ClipCell, 'r1c1'>, row: number, col: number): string | undefined {
  if (r1c1 === undefined) return undefined;
  const pieces = r1c1.match(PIECE) ?? [];
  let out = '';
  /** Where the sheet name of the next reference starts, so that `#REF!` replaces it too. */
  let sheet = -1;
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    const next = pieces[i + 1];
    if (next?.startsWith('!')) {
      sheet = out.length;
      out += piece;
      continue;
    }
    if (piece === '!') {
      out += piece;
      continue;
    }
    const first = next?.startsWith('(') ? null : end(piece, row, col);
    const second = first && next === ':' ? end(pieces[i + 2], row, col) : null;
    const range = first && second && sameShape(first, second) ? second : null;
    // A lone `R` or `C3` is a whole row or column only in a range; `R[1]` needs no range.
    if (!first || (!range && isWhole(first) && !first.bracket)) {
      out += piece;
      sheet = -1;
      continue;
    }
    const from = a1(first);
    const to = range ? a1(range) : from;
    if (from === null || to === null) out = `${sheet < 0 ? out : out.slice(0, sheet)}#REF!`;
    else if (range) out += `${from}:${to}`;
    else out += isWhole(first) ? `${from}:${from}` : from;
    if (range) i += 2;
    sheet = -1;
  }
  return out;
}
