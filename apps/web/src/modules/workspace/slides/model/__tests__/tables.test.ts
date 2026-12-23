// Rules R7 and R8: what stands at each crossing of a table.
import { describe, expect, test } from 'bun:test';
import type { CellEntry, Track } from '../raw';
import { layoutTable } from '../tables';

const track = (id: string, pos: string, deleted = false): Track => ({ id, pos, size: 100, deleted });
const ROWS = [track('r1', 'A'), track('r2', 'B'), track('r3', 'C')];
const COLS = [track('c1', 'A'), track('c2', 'B'), track('c3', 'C')];
const cell = (row: string, col: string, nonce: string, extra: Partial<CellEntry> = {}): CellEntry => ({
  key: `${row}:${col}:${nonce}`, row, col, body: null, fill: null, vAlign: null, inset: null, spanTo: null,
  borders: { top: null, right: null, bottom: null, left: null }, ...extra,
});
/** Each shown cell as `row col rowSpan colSpan`. */
const shape = (rows: Track[], cols: Track[], cells: CellEntry[]) =>
  layoutTable(rows, cols, cells).cells.map((c) => `${c.row}${c.col}:${c.rowSpan}x${c.colSpan}`);

describe('cells at one crossing', () => {
  test('each property comes from the lowest key that has it, the bodies stand in key order', () => {
    const blue = { type: 'none' as const };
    const red = { type: 'solid' as const, color: { c: '#ff0000' } };
    const line = { type: 'none' as const };
    const found = layoutTable(ROWS, COLS, [
      cell('r1', 'c1', 'b', { fill: red, vAlign: 'bottom', borders: { top: line, right: null, bottom: null, left: null } }),
      cell('r1', 'c1', 'a', { fill: blue }),
    ]).cells[0];
    expect([found.fill, found.vAlign, found.borders.top, found.borders.left]).toEqual([blue, 'bottom', line, null]);
    expect(found.bodies.map((b) => b.key)).toEqual(['r1:c1:a', 'r1:c1:b']);
  });

  test('a crossing without a cell has one place to type', () => {
    const table = layoutTable(ROWS.slice(0, 1), COLS.slice(0, 2), []);
    expect(table.cells.map((c) => c.bodies)).toEqual([[], []]);
    expect(table.rows.map((r) => r.id)).toEqual(['r1']);
  });
});

describe('merges', () => {
  test('a merge runs to its end and covers what lies between', () => {
    expect(shape(ROWS, COLS, [cell('r1', 'c1', 'a', { spanTo: ['r2', 'c2'] })])).toEqual(['00:2x2', '02:1x1', '12:1x1', '20:1x1', '21:1x1', '22:1x1']);
  });

  test('a cell of a deleted line is not shown and its merge does not count', () => {
    const rows = [track('r1', 'A', true), ROWS[1], ROWS[2]];
    expect(shape(rows, COLS, [cell('r1', 'c1', 'a', { spanTo: ['r3', 'c3'] })])).toEqual(['00:1x1', '01:1x1', '02:1x1', '10:1x1', '11:1x1', '12:1x1']);
  });

  test('a deleted end moves to the nearest one towards the start', () => {
    const rows = [ROWS[0], ROWS[1], track('r3', 'C', true)];
    expect(shape(rows, COLS, [cell('r1', 'c1', 'a', { spanTo: ['r3', 'c2'] })])).toEqual(['00:2x2', '02:1x1', '12:1x1']);
  });

  test('an end that is unknown or before the start means no merge', () => {
    for (const spanTo of [['r9', 'c2'], ['r2', 'c9']] as const) {
      expect(shape(ROWS, COLS, [cell('r2', 'c2', 'a', { spanTo })]).length).toBe(9);
    }
    expect(shape(ROWS, COLS, [cell('r2', 'c2', 'a', { spanTo: ['r1', 'c3'] })]).length).toBe(9);
    expect(shape(ROWS, COLS, [cell('r2', 'c2', 'a', { spanTo: ['r3', 'c1'] })]).length).toBe(9);
  });

  test('merges are taken by row then column, one that covers an earlier one is left out', () => {
    expect(shape(ROWS, COLS, [
      cell('r1', 'c2', 'a', { spanTo: ['r2', 'c2'] }),
      cell('r2', 'c1', 'a', { spanTo: ['r2', 'c3'] }),
      cell('r3', 'c1', 'a', { spanTo: ['r3', 'c2'] }),
    ])).toEqual(['00:1x1', '01:2x1', '02:1x1', '10:1x1', '12:1x1', '20:1x2', '22:1x1']);
  });

  test('the merge of a covered cell is left out, and its span comes from the lowest key', () => {
    expect(shape(ROWS, COLS, [
      cell('r1', 'c1', 'b', { spanTo: ['r1', 'c3'] }),
      cell('r1', 'c1', 'a', { spanTo: ['r2', 'c1'] }),
      cell('r2', 'c1', 'a', { spanTo: ['r3', 'c3'] }),
    ])).toEqual(['00:2x1', '01:1x1', '02:1x1', '11:1x1', '12:1x1', '20:1x1', '21:1x1', '22:1x1']);
  });
});
