import { cutText, toLf } from './cellText';
import { MAX_CELLS, MAX_COLS, MAX_INPUT, MAX_ROWS, MAX_TEXT } from './limits';
import type { ClipCell, ClipTable, Dropped } from './types';

/**
 * Writes every row and column of the table, so the caller cuts a copy of whole rows or columns to the
 * cells in use. Empty where the text would be longer than `readTsv` reads.
 */
export function toTsv({ rows, cols, cells }: ClipTable): string {
  // One separator between each two places, so this much is there before any text.
  if (rows * cols - 1 > MAX_INPUT) return '';
  const lines: string[] = [];
  let length = rows * cols - 1;
  for (let row = 1; row <= rows; row += 1) {
    const line: string[] = [];
    for (let col = 1; col <= cols; col += 1) {
      const text = toLf(cells.get(`${row}:${col}`)?.text ?? '');
      const misread = text.startsWith('"') || text.includes('\t') || text.includes('\n');
      const written = misread ? `"${text.replaceAll('"', '""')}"` : text;
      length += written.length;
      if (length > MAX_INPUT) return '';
      line.push(written);
    }
    lines.push(line.join('\t'));
  }
  // A reader drops one final line break, so a last row that is empty text needs one more.
  const last = lines.length > 1 && lines[lines.length - 1] === '' ? '\n' : '';
  return length + last.length > MAX_INPUT ? '' : lines.join('\n') + last;
}

const BREAK = /[\t\r\n]/g;

function delimiterFrom(text: string, from: number): number {
  BREAK.lastIndex = from;
  return BREAK.exec(text)?.index ?? text.length;
}

/** The quoted cell that opens at `from`, or `null` when no quote closes the whole cell. */
function quoted(text: string, from: number): { value: string; end: number } | null {
  let at = from + 1;
  for (;;) {
    const quote = text.indexOf('"', at);
    if (quote < 0) return null;
    if (text[quote + 1] === '"') {
      at = quote + 2;
      continue;
    }
    if (delimiterFrom(text, quote + 1) !== quote + 1) return null;
    return { value: toLf(text.slice(from + 1, quote).replaceAll('""', '"')), end: quote + 1 };
  }
}

export function readTsv(input: string): ClipTable {
  const dropped = new Set<Dropped>();
  if (input.length > MAX_INPUT) dropped.add('size');
  const text = cutText(input, MAX_INPUT);
  const cells = new Map<string, ClipCell>();
  let row = 1;
  let col = 1;
  let cols = 1;
  let at = 0;
  for (;;) {
    let cell = text[at] === '"' ? quoted(text, at) : null;
    if (!cell) {
      const end = delimiterFrom(text, at);
      cell = { value: text.slice(at, end), end };
    }
    if (col > MAX_COLS) dropped.add('columns');
    else {
      cols = Math.max(cols, col);
      if (cell.value !== '') {
        if (cells.size === MAX_CELLS) {
          dropped.add('cells');
          break;
        }
        if (cell.value.length > MAX_TEXT) dropped.add('text');
        cells.set(`${row}:${col}`, { text: cutText(cell.value, MAX_TEXT) });
      }
    }
    if (cell.end >= text.length) break;
    at = cell.end + 1;
    if (text[cell.end] === '\t') {
      col += 1;
      continue;
    }
    if (text[cell.end] === '\r' && text[at] === '\n') at += 1;
    if (at >= text.length) break;
    if (row === MAX_ROWS) {
      dropped.add('rows');
      break;
    }
    row += 1;
    col = 1;
  }
  return { rows: row, cols, cells, merges: [], ...(dropped.size ? { dropped: [...dropped] } : {}) };
}
