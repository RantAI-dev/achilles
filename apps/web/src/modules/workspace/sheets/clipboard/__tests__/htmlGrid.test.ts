import { describe, expect, it } from 'bun:test';
import { createGrid, placeTable, type TableSource } from '../htmlGrid';
import { MAX_CELLS, MAX_COLS, MAX_MERGED_CELLS, MAX_MERGES, MAX_ROWS } from '../limits';
import type { Dropped } from '../types';

/** A cell as `[across, down]`; what it holds is its place in its row. */
type Span = [number, number];
function place(rows: number, cells: (row: number) => Span[]) {
  const dropped = new Set<Dropped>();
  const grid = createGrid<number>(dropped);
  const source: TableSource<Span> = {
    rows,
    group: () => null,
    cells,
    span: ([across, down]) => ({ across, down }),
    read: (_cell, index) => index,
  };
  placeTable(grid, source);
  return { grid, dropped: [...dropped] };
}
const one: Span = [1, 1];
const covered = (merges: { top: number; left: number; bottom: number; right: number }[]) =>
  merges.reduce((sum, m) => sum + (m.bottom - m.top + 1) * (m.right - m.left + 1), 0);

describe('placeTable', () => {
  it('puts a cell after the columns that spans from above cover', () => {
    const { grid } = place(2, (row) => (row === 0 ? [[2, 2], one] : [one]));
    expect([...grid.cells.keys()]).toEqual(['1:1', '1:3', '2:3']);
    expect([grid.rows, grid.cols]).toEqual([2, 3]);
  });

  it('stops at the rows of a sheet', () => {
    const { grid, dropped } = place(MAX_ROWS + 2, () => []);
    expect([grid.rows, dropped]).toEqual([MAX_ROWS, ['rows']]);
  });

  it('stops at the columns of a sheet', () => {
    const { grid, dropped } = place(1, () => Array.from({ length: MAX_COLS + 2 }, () => one));
    expect([grid.cols, grid.cells.size, dropped]).toEqual([MAX_COLS, MAX_COLS, ['columns']]);
  });

  it('keeps as many cells as a workbook holds', () => {
    const row = Array.from({ length: 1_000 }, () => one);
    const { grid, dropped } = place(251, () => row);
    expect([grid.cells.size, dropped]).toEqual([MAX_CELLS, ['cells']]);
  });

  it('bounds what spans cover, however many ask for more', () => {
    const { grid, dropped } = place(2_000, () => Array.from({ length: 40 }, (): Span => [1_000, 65_534]));
    expect(covered(grid.merges)).toBeLessThanOrEqual(MAX_MERGED_CELLS);
    expect(dropped).toContain('merges');
  });

  it('keeps as many merges as a workbook holds', () => {
    const row = Array.from({ length: 1_000 }, (): Span => [2, 1]);
    const { grid, dropped } = place(11, () => row);
    expect([grid.merges.length, dropped]).toEqual([MAX_MERGES, ['merges']]);
  });
});
