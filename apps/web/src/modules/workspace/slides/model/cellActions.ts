// The cells of a table: their format, the merges and the cell a person types into (rules W6, R7, R8).
import * as Y from 'yjs';
import type { Planned, View } from './actions';
import { patch } from './boxActions';
import { Build, newId } from './build';
import * as rule from './keyValues';
import { CELL_RULES } from './keys';
import { gridOf, liveOf, type Grid } from './tableActions';
import { places } from './tables';
import { isId, same } from './values';
import { change, type Write } from './writer';
import type { FillValue, LineValue } from './styleValues';

/** A row and a column of a table. */
export type CellAt = readonly [row: string, col: string];
/** All cells between two corners, both in. */
export interface CellArea { from: CellAt; to: CellAt }
/** `null` deletes a key; a key that is left out stays. */
export interface CellFormat {
  fill?: FillValue | null;
  vAlign?: 'top' | 'middle' | 'bottom' | null;
  inset?: readonly [number, number, number, number] | null;
  borderTop?: LineValue | null;
  borderRight?: LineValue | null;
  borderBottom?: LineValue | null;
  borderLeft?: LineValue | null;
}

const KEYS = Object.keys(CELL_RULES) as (keyof CellFormat)[];

interface Stored { key: string; map: Y.Map<unknown> }

/** The stored cells of each crossing, the lowest key first. */
function crossings(grid: Grid): Map<string, Stored[]> {
  const out = new Map<string, Stored[]>();
  for (const [key, map] of [...grid.cells].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const parts = key.split(':');
    if (parts.length !== 3 || !parts.every(isId) || !(map instanceof Y.Map)) continue;
    const at = `${parts[0]}:${parts[1]}`;
    out.set(at, [...(out.get(at) ?? []), { key, map: map as Y.Map<unknown> }]);
  }
  return out;
}

/** A table, its live rows and columns, and what makes the cells that are missing. */
function open(view: View, page: string, table: string) {
  const grid = gridOf(view, page, table);
  if (!grid) return null;
  const rows = liveOf(grid.tracks.rows);
  const cols = liveOf(grid.tracks.cols);
  const build = new Build();
  const stored = crossings(grid);
  let made = 0;
  const here = (r: number, c: number): Stored[] => stored.get(`${rows[r].id}:${cols[c].id}`) ?? [];
  /** The cell a format goes to: the lowest at the crossing, made first where there is none. */
  const target = (r: number, c: number): Stored => {
    const found = here(r, c)[0];
    if (found) return found;
    const key = `${rows[r].id}:${cols[c].id}:${newId()}`;
    made += 1;
    return { key, map: build.cell(grid.cells, key) };
  };
  /** The places of an area among the live lines; `null` when a corner is not there. */
  const rect = ({ from, to }: CellArea) => {
    const [r1, r2] = [from, to].map(([row]) => rows.findIndex((found) => found.id === row)).sort((a, b) => a - b);
    const [c1, c2] = [from, to].map(([, col]) => cols.findIndex((found) => found.id === col)).sort((a, b) => a - b);
    return r1 < 0 || c1 < 0 ? null : { r1, c1, r2, c2 };
  };
  const plan = <T>(result: T, writes: Write[]): Planned<T> => ({
    result,
    writes: [...build.writes, ...writes],
    adds: { cells: made, blocks: build.blocks, bytes: build.bytes, tables: new Map([[grid.key, { cells: made }]]) },
  });
  return { grid, rows, cols, here, target, rect, plan };
}
type Open = NonNullable<ReturnType<typeof open>>;
type Rect = NonNullable<ReturnType<Open['rect']>>;

export function planFormatCells(view: View, page: string, table: string, area: CellArea, format: CellFormat): Planned<undefined> {
  const found = open(view, page, table);
  const rect = found?.rect(area);
  if (!found || !rect) return null;
  const writes: Write[] = [];
  for (let r = rect.r1; r <= rect.r2; r++) {
    for (let c = rect.c1; c <= rect.c2; c++) {
      const cells = found.here(r, c);
      const set = KEYS.flatMap((key): [string, unknown][] => {
        const value = format[key];
        if (value === undefined || value === null || CELL_RULES[key](value) === null) return [];
        const held = cells.find((cell) => CELL_RULES[key](cell.map.get(key)) !== null)?.map.get(key);
        return same(held, value) ? [] : [[key, structuredClone(value)]];
      });
      if (set.length > 0) writes.push(...patch(found.target(r, c).map, set));
      // Cleared in every cell of the crossing, or the next one would show (R7).
      for (const { map } of cells) {
        const gone = KEYS.filter((key) => format[key] === null && map.has(key));
        writes.push(...patch(map, gone.map((key) => [key, undefined])));
      }
    }
  }
  return found.plan(undefined, writes);
}

/**
 * What each crossing with a `spanTo` covers: up to the end as a reader takes it (R8), else the
 * crossing alone.
 */
function merged(found: Open): (Rect & { cells: Stored[] })[] {
  const ends = { rows: places(found.grid.tracks.rows), cols: places(found.grid.tracks.cols) };
  return found.rows.flatMap((_, r) =>
    found.cols.flatMap((__, c) => {
      const cells = found.here(r, c).filter((cell) => cell.map.has('spanTo'));
      if (cells.length === 0) return [];
      const to = cells.map((cell) => rule.spanTo(cell.map.get('spanTo'))).find((span) => span !== null);
      const row = to ? ends.rows.get(to[0]) : undefined;
      const col = to ? ends.cols.get(to[1]) : undefined;
      const held = row && col && row.at >= r && col.at >= c;
      return [{ r1: r, c1: c, r2: held ? row.end : r, c2: held ? col.end : c, cells }];
    }),
  );
}

const meet = (a: Rect, b: Rect) => a.r1 <= b.r2 && b.r1 <= a.r2 && a.c1 <= b.c2 && b.c1 <= a.c2;
const unmerged = (cells: readonly Stored[]) => cells.map(({ map }) => change(() => map.delete('spanTo')));

export function planMerge(view: View, page: string, table: string, area: CellArea): Planned<undefined> {
  const found = open(view, page, table);
  const rect = found?.rect(area);
  if (!found || !rect || (rect.r1 === rect.r2 && rect.c1 === rect.c2)) return null;
  const touched = merged(found).filter((other) => meet(other, rect));
  const [only] = touched;
  if (touched.length === 1 && (['r1', 'c1', 'r2', 'c2'] as const).every((key) => only[key] === rect[key])) return null;
  // Two merges must not overlap: the new one takes the place of each it touches.
  const writes = touched.filter((other) => other.r1 !== rect.r1 || other.c1 !== rect.c1).flatMap((other) => unmerged(other.cells));
  const end = [found.rows[rect.r2].id, found.cols[rect.c2].id];
  const first = found.target(rect.r1, rect.c1).map;
  return found.plan(undefined, [...writes, change(() => first.set('spanTo', end), end)]);
}

export function planUnmerge(view: View, page: string, table: string, area: CellArea): Planned<undefined> {
  const found = open(view, page, table);
  const rect = found?.rect(area);
  if (!found || !rect) return null;
  return found.plan(undefined, merged(found).filter((other) => meet(other, rect)).flatMap((other) => unmerged(other.cells)));
}

export function planCellForTyping(view: View, page: string, table: string, row: string, col: string): Planned<string | null> {
  const found = open(view, page, table);
  const rect = found?.rect({ from: [row, col], to: [row, col] });
  if (!found || !rect) return null;
  const { key } = found.target(rect.r1, rect.c1);
  return found.plan<string | null>(key, []);
}
