import { MAX_CELLS, MAX_COLS, MAX_MERGED_CELLS, MAX_MERGES, MAX_ROWS } from './limits';
import type { Area, Dropped } from './types';

/** One HTML table as the grid needs it, so that placing cells does not depend on a DOM. */
export interface TableSource<C> {
  rows: number;
  /** Rows of equal value are one row group, which a row span does not leave. */
  group(row: number): unknown;
  cells(row: number): C[];
  /** As written: `down` 0 is the rest of the row group. */
  span(cell: C): { across: number; down: number };
  /** What the cell holds, or `null` for nothing. `index` counts the cells of its row. */
  read(cell: C, index: number, row: number): unknown;
}

export interface Grid<T> {
  cells: Map<string, T>;
  merges: Area[];
  rows: number;
  cols: number;
  dropped: Set<Dropped>;
  merged: number;
  /** By column, the last row that a span from above covers. Rows only grow, so tables share it. */
  busy: Int32Array;
}

export const createGrid = <T>(dropped: Set<Dropped>): Grid<T> =>
  ({ cells: new Map(), merges: [], rows: 0, cols: 0, dropped, merged: 0, busy: new Int32Array(MAX_COLS + 1) });

/** Puts the cells of one row, each in the first column that no span from above covers. */
function placeRow<C, T>(grid: Grid<T>, source: TableSource<C>, row: number, groupEnd: number): void {
  const at = grid.rows;
  let col = 1;
  let index = 0;
  for (const cell of source.cells(row)) {
    while (col <= MAX_COLS && grid.busy[col] >= at) col += 1;
    if (col > MAX_COLS) {
      grid.dropped.add('columns');
      return;
    }
    const span = source.span(cell);
    let across = Math.min(Math.max(span.across, 1), MAX_COLS - col + 1);
    let down = Math.min(span.down || MAX_ROWS, groupEnd - at + 1);
    // The sum of all spans is bounded, so the loops over them are too.
    if (across * down > 1 && grid.merged + across * down > MAX_MERGED_CELLS) {
      grid.dropped.add('merges');
      across = down = 1;
    }
    let free = 1;
    while (free < across && grid.busy[col + free] < at) free += 1;
    across = free;
    if (across * down > 1) {
      grid.merged += across * down;
      if (grid.merges.length < MAX_MERGES) {
        grid.merges.push({ top: at, left: col, bottom: at + down - 1, right: col + across - 1 });
      } else grid.dropped.add('merges');
      if (down > 1) grid.busy.fill(at + down - 1, col, col + across);
    }
    const read = source.read(cell, index, row) as T | null;
    if (read !== null) {
      if (grid.cells.size < MAX_CELLS) grid.cells.set(`${at}:${col}`, read);
      else grid.dropped.add('cells');
    }
    grid.cols = Math.max(grid.cols, col + across - 1);
    col += across;
    index += 1;
  }
}

/** Puts a table below what the grid holds. */
export function placeTable<C, T>(grid: Grid<T>, source: TableSource<C>): void {
  const first = grid.rows + 1;
  const ends: number[] = [];
  for (let row = source.rows - 1; row >= 0; row -= 1) {
    const sameGroup = row + 1 < source.rows && source.group(row + 1) === source.group(row);
    ends[row] = sameGroup ? ends[row + 1] : Math.min(first + row, MAX_ROWS);
  }
  for (let row = 0; row < source.rows; row += 1) {
    if (grid.rows === MAX_ROWS) {
      grid.dropped.add('rows');
      return;
    }
    grid.rows += 1;
    placeRow(grid, source, row, ends[row]);
  }
}
