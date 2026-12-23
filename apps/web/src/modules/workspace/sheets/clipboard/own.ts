import {
  MAX_CELLS, MAX_COLS, MAX_FORMULA, MAX_INPUT, MAX_MERGED_CELLS, MAX_MERGES, MAX_ROWS, MAX_SIZE_PX, MAX_TEXT,
} from './limits';
import { readStyle } from './ownStyle';
import { entries, field, must, number, record, text, whole } from './ownValues';
import type { Area, ClipCell, ClipSource, ClipTable, StoredCell } from './types';

const VERSION = 1;
const KEY = /^([1-9]\d{0,5}):([1-9]\d{0,4})$/;
/** docs/sheets.md "Schema": the ids of a document. */
const ID = /^[A-Za-z0-9_-]{1,16}$/;
const ARRAY_END = /^[A-Za-z0-9_-]{1,16}:[A-Za-z0-9_-]{1,16}$/;
const MAX_DOCUMENT = 200;
const MAX_COPY_ID = 64;

/** Our own clipboard type: the stored cells and where they were copied from. */
export function toOwn({ rows, cols, cells, merges, colSizes, source }: ClipTable): string {
  return JSON.stringify({ version: VERSION, rows, cols, cells: [...cells], merges, colSizes, source });
}

function formula(value: unknown, max: number): string {
  const read = text(value, max);
  must(read.startsWith('='));
  return read;
}

function stored(value: unknown): StoredCell {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return number(value);
  if (typeof value === 'string') {
    must(value !== '');
    // One more than a text holds, for the `'` that escapes it.
    return value.startsWith('=') ? formula(value, MAX_FORMULA) : text(value, MAX_TEXT + 1);
  }
  const array = record(value);
  const to = text(field(array, 'to'), 33);
  must(Object.keys(array).length === 2 && ARRAY_END.test(to));
  return { f: formula(field(array, 'f'), MAX_FORMULA), to };
}

function cell(value: unknown): ClipCell {
  const from = record(value);
  const read: ClipCell = { text: text(field(from, 'text'), MAX_TEXT) };
  if (Object.hasOwn(from, 'stored')) read.stored = stored(from.stored);
  if (Object.hasOwn(from, 'formula')) read.formula = formula(from.formula, MAX_TEXT);
  if (Object.hasOwn(from, 'r1c1')) read.r1c1 = formula(from.r1c1, MAX_FORMULA);
  if (Object.hasOwn(from, 'value')) {
    const held = from.value;
    read.value = typeof held === 'boolean' ? held : typeof held === 'string' ? text(held, MAX_TEXT) : number(held);
  }
  if (Object.hasOwn(from, 'style')) read.style = readStyle(from.style);
  return read;
}

function cellsOf(value: unknown, rows: number, cols: number): Map<string, ClipCell> {
  const cells = new Map<string, ClipCell>();
  for (const entry of entries(value, MAX_CELLS)) {
    const [key, held] = entries(entry, 2);
    const place = KEY.exec(text(key, 12));
    must(place !== null && Number(place[1]) <= rows && Number(place[2]) <= cols && !cells.has(place[0]));
    cells.set(place[0], cell(held));
  }
  return cells;
}

function area(value: unknown, rows: number, cols: number): Area {
  const from = record(value);
  const top = whole(field(from, 'top'), 1, rows);
  const left = whole(field(from, 'left'), 1, cols);
  return { top, left, bottom: whole(field(from, 'bottom'), top, rows), right: whole(field(from, 'right'), left, cols) };
}

/** Merges inside the table that cover more than one cell each and none twice. */
function mergesOf(value: unknown, rows: number, cols: number): Area[] {
  const covered = new Set<number>();
  return entries(value, MAX_MERGES).map((entry) => {
    const merge = area(entry, rows, cols);
    const size = (merge.bottom - merge.top + 1) * (merge.right - merge.left + 1);
    must(size > 1 && covered.size + size <= MAX_MERGED_CELLS);
    for (let row = merge.top; row <= merge.bottom; row += 1) {
      for (let col = merge.left; col <= merge.right; col += 1) {
        const at = row * (MAX_COLS + 1) + col;
        must(!covered.has(at));
        covered.add(at);
      }
    }
    return merge;
  });
}

function sourceOf(value: unknown): ClipSource {
  const from = record(value);
  const document = text(field(from, 'document'), MAX_DOCUMENT);
  const sheet = text(field(from, 'sheet'), 16);
  const copyId = text(field(from, 'copyId'), MAX_COPY_ID);
  const cut = field(from, 'cut');
  must(document !== '' && ID.test(sheet) && copyId !== '' && typeof cut === 'boolean');
  return { document, sheet, area: area(field(from, 'area'), MAX_ROWS, MAX_COLS), cut, copyId };
}

function table(value: unknown): ClipTable {
  const from = record(value);
  must(field(from, 'version') === VERSION);
  const rows = whole(field(from, 'rows'), 1, MAX_ROWS);
  const cols = whole(field(from, 'cols'), 1, MAX_COLS);
  const read: ClipTable = {
    rows, cols, cells: cellsOf(field(from, 'cells'), rows, cols), merges: mergesOf(field(from, 'merges'), rows, cols),
  };
  if (Object.hasOwn(from, 'colSizes')) {
    read.colSizes = entries(from.colSizes, cols).map((size) => {
      if (size === null) return undefined;
      const pixels = number(size);
      must(pixels > 0 && pixels <= MAX_SIZE_PX);
      return pixels;
    });
  }
  if (Object.hasOwn(from, 'source')) read.source = sourceOf(from.source);
  return read;
}

/** Any page can write this type, so everything is checked; `null` when anything does not fit. */
export function readOwn(written: string): ClipTable | null {
  if (written.length > MAX_INPUT) return null;
  try {
    return table(JSON.parse(written));
  } catch {
    return null;
  }
}
