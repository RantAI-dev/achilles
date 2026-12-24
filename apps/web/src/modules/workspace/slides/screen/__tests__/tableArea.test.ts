import { describe, expect, it } from 'bun:test';
import type { TableBox, TableCell } from '../../deck';
import { beside, borderParts, following, gridOf, rectOf, slotAt, spotAt } from '../table/area';

const stroke = { type: 'none' as const };
const cell = (row: number, col: number, rowSpan = 1, colSpan = 1): TableCell => ({
  row, col, rowSpan, colSpan,
  fill: { type: 'none' }, vAlign: 'top', inset: [0, 0, 0, 0],
  borders: { top: stroke, right: stroke, bottom: stroke, left: stroke },
  bodies: [],
});

/** Three by three; (0,1) spans two columns, (1,0) two rows. */
const table = {
  rows: ['r0', 'r1', 'r2'].map((id) => ({ id, size: 100 })),
  cols: ['c0', 'c1', 'c2'].map((id) => ({ id, size: 200 })),
  cells: [cell(0, 0), cell(0, 1, 1, 2), cell(1, 0, 2, 1), cell(1, 1), cell(1, 2), cell(2, 1), cell(2, 2)],
} as unknown as TableBox;
const spot = (row: number, col: number) => spotAt(table, row, col);
const places = (from: readonly [number, number], to: readonly [number, number]) => rectOf(table, spot(...from), spot(...to));

describe('an area of cells', () => {
  it('is the rectangle of its corners, from either one, grown until it holds each merge whole', () => {
    expect(places([2, 2], [1, 1])).toStrictEqual({ r1: 1, c1: 1, r2: 2, c2: 2 });
    // Touches (0,1..2), so it takes column 2 as well.
    expect(places([0, 1], [1, 1])).toStrictEqual({ r1: 0, c1: 1, r2: 1, c2: 2 });
    // Touches the tall cell, which pulls in the row below, and nothing more.
    expect(places([1, 0], [1, 1])).toStrictEqual({ r1: 1, c1: 0, r2: 2, c2: 1 });
    // One merge leads to the next.
    expect(places([0, 2], [1, 0])).toStrictEqual({ r1: 0, c1: 0, r2: 2, c2: 2 });
    expect(rectOf(table, ['gone', 'c0'], spot(0, 0))).toBeNull();
  });

  it('is walked by arrows over covered places and by Tab row after row', () => {
    const at = (row: number, col: number) => table.cells.find((found) => found.row === row && found.col === col)!;
    const where = (found: TableCell | undefined) => found && [found.row, found.col];
    expect(where(beside(table, at(0, 0), [1, 0]))).toStrictEqual([0, 1]);
    expect(where(beside(table, at(1, 0), [0, 1]))).toBeUndefined();
    expect(where(beside(table, at(0, 1), [0, 1]))).toStrictEqual([1, 1]);
    expect(where(beside(table, at(2, 1), [-1, 0]))).toStrictEqual([1, 0]);
    expect(where(following(table, at(0, 1), 1))).toStrictEqual([1, 0]);
    expect(where(following(table, at(2, 1), -1))).toStrictEqual([1, 2]);
    expect(where(following(table, at(2, 2), 1))).toBeUndefined();
    expect(where(following(table, at(0, 0), -1))).toBeUndefined();
  });

  it('is found under a point from the lines, which follow the drawn rows', () => {
    const grid = gridOf(table, [100, 300, 100]);
    expect([grid.xs, grid.ys]).toStrictEqual([[0, 200, 400, 600], [0, 100, 400, 500]]);
    expect(slotAt(grid, [250, 399])).toStrictEqual([1, 1]);
    expect(slotAt(grid, [600, 500])).toStrictEqual([2, 2]);
    expect(slotAt(grid, [601, 0])).toBeNull();
    expect(slotAt(grid, [0, -1])).toBeNull();
    expect(gridOf(table).ys).toStrictEqual([0, 100, 200, 300]);
  });
});

describe('the sides a border is put on', () => {
  const line = { type: 'solid' as const, color: { c: 'tx1' }, width: 9525 };
  const sides = (scope: 'all' | 'outer' | 'inner' | 'none', from: [number, number], to: [number, number]) =>
    Object.fromEntries(
      borderParts(table, rectOf(table, spot(...from), spot(...to))!, scope, line).map(([area, format]) => [
        `${area.from[0]}${area.from[1]}`,
        Object.keys(format).map((key) => key.slice(6, 7)).join(''),
      ]),
    );

  it('all are those of the cells and those that face them from outside', () => {
    expect(sides('all', [1, 1], [1, 1])).toStrictEqual({ r1c1: 'TRBL', r0c1: 'B', r1c2: 'L', r2c1: 'T', r1c0: 'R' });
  });

  it('outer ones are those of the edge, from both sides, and inner ones those between two cells of the area', () => {
    expect(sides('outer', [1, 1], [2, 2])).toStrictEqual({ r1c1: 'TL', r1c2: 'TR', r2c1: 'BL', r2c2: 'RB', r0c1: 'B', r1c0: 'R' });
    expect(sides('inner', [1, 1], [2, 2])).toStrictEqual({ r1c1: 'RB', r1c2: 'BL', r2c1: 'TR', r2c2: 'TL' });
  });

  it('none takes the value that shows no line', () => {
    const [[, format]] = borderParts(table, { r1: 0, c1: 0, r2: 0, c2: 0 }, 'none', line);
    expect(Object.values(format)).toStrictEqual(Array(4).fill({ type: 'none' }));
  });
});
