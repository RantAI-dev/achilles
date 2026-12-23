import { describe, expect, test } from 'bun:test';
import type { Area, BorderEdge, BorderSide, SheetStyle } from '../../model/types';
import { borderWrites, type BorderChoice, type BorderedSheet } from '../format/borders';

type Border = NonNullable<SheetStyle['border']>;

const THIN: BorderEdge = { style: 'thin' };
const RED: BorderEdge = { style: 'thick', color: '#D93025' };
const SIDES: BorderSide[] = ['top', 'right', 'bottom', 'left'];

/** Cells that keep the edges written to them, as the model merges a change into a style. */
function sheet(options: { rows?: number; cols?: number; merges?: Area[]; hidden?: number[] } = {}) {
  const { rows = 10, cols = 8, merges = [], hidden = [] } = options;
  const held = new Map<string, Border>();
  const read: BorderedSheet = {
    rowCount: rows,
    colCount: cols,
    merges,
    rowHidden: (row) => hidden.includes(row),
    colHidden: () => false,
    border: (row, col) => held.get(`${row}:${col}`),
  };
  const write = (area: Area, choice: BorderChoice, edge = THIN) => {
    const writes = borderWrites(read, area, choice, edge);
    for (const { area: at, change } of writes) {
      for (let row = at.top; row <= at.bottom; row += 1) {
        for (let col = at.left; col <= at.right; col += 1) {
          const next: Border = change.border === null ? {} : { ...held.get(`${row}:${col}`) };
          for (const side of SIDES) {
            const value = change.border?.[side];
            if (value === null) delete next[side];
            else if (value) next[side] = value;
          }
          if (Object.keys(next).length) held.set(`${row}:${col}`, next);
          else held.delete(`${row}:${col}`);
        }
      }
    }
    return writes;
  };
  /** The sides a cell holds, as letters in the order top, right, bottom, left. */
  const at = (row: number, col: number) => SIDES.filter((side) => held.get(`${row}:${col}`)?.[side]).map((side) => side[0]).join('');
  const block = (area: Area) =>
    Array.from({ length: area.bottom - area.top + 1 }, (_, row) =>
      Array.from({ length: area.right - area.left + 1 }, (_, col) => at(area.top + row, area.left + col)),
    );
  return { read, write, at, block, edge: (row: number, col: number, side: BorderSide) => held.get(`${row}:${col}`)?.[side] };
}

const square = { top: 2, left: 2, bottom: 4, right: 4 };
const cell = (row: number, col: number) => ({ top: row, left: col, bottom: row, right: col });

describe('the edges a choice draws', () => {
  test.each<[BorderChoice, string[][]]>([
    ['all', [['trbl', 'trbl', 'trbl'], ['trbl', 'trbl', 'trbl'], ['trbl', 'trbl', 'trbl']]],
    ['outer', [['tl', 't', 'tr'], ['l', '', 'r'], ['bl', 'b', 'rb']]],
    ['inner', [['rb', 'rbl', 'bl'], ['trb', 'trbl', 'tbl'], ['tr', 'trl', 'tl']]],
    ['horizontal', [['b', 'b', 'b'], ['tb', 'tb', 'tb'], ['t', 't', 't']]],
    ['vertical', [['r', 'rl', 'l'], ['r', 'rl', 'l'], ['r', 'rl', 'l']]],
    ['top', [['t', 't', 't'], ['', '', ''], ['', '', '']]],
    ['bottom', [['', '', ''], ['', '', ''], ['b', 'b', 'b']]],
    ['left', [['l', '', ''], ['l', '', ''], ['l', '', '']]],
    ['right', [['', '', 'r'], ['', '', 'r'], ['', '', 'r']]],
  ])('%s', (choice, shown) => {
    const given = sheet();
    given.write(square, choice);
    const order = (text: string) => [...text].sort().join('');
    expect(given.block(square).map((row) => row.map(order))).toEqual(shown.map((row) => row.map(order)));
  });

  test('none takes all of them', () => {
    const given = sheet();
    given.write(square, 'all');
    given.write(square, 'none');
    expect(given.block(square).flat().join('')).toBe('');
  });
});

describe('a line between two cells is one line', () => {
  test('none on a cell leaves no line of a neighbour', () => {
    const given = sheet();
    given.write(square, 'all');
    given.write(cell(3, 3), 'none');
    expect([given.edge(2, 3, 'bottom'), given.edge(4, 3, 'top'), given.edge(3, 2, 'right'), given.edge(3, 4, 'left')]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(given.edge(2, 3, 'top')).toEqual(THIN);
  });

  test('a later choice replaces the neighbour\'s side of the line', () => {
    const given = sheet();
    given.write(cell(2, 2), 'all', THIN);
    given.write(cell(3, 2), 'top', RED);
    given.write(cell(2, 3), 'left', RED);
    expect([given.edge(2, 2, 'bottom'), given.edge(3, 2, 'top')]).toEqual([undefined, RED]);
    expect([given.edge(2, 2, 'right'), given.edge(2, 3, 'left')]).toEqual([undefined, RED]);
  });

  test('the neighbour is also the next row in view above hidden ones', () => {
    const given = sheet({ hidden: [3, 4] });
    given.write(cell(2, 1), 'bottom');
    given.write(cell(5, 1), 'none');
    expect(given.edge(2, 1, 'bottom')).toBeUndefined();
  });

  test('nothing is written outside the sheet', () => {
    const given = sheet({ rows: 3, cols: 3 });
    const writes = given.write({ top: 1, left: 1, bottom: 3, right: 3 }, 'outer');
    expect(writes.every(({ area }) => area.top >= 1 && area.left >= 1 && area.bottom <= 3 && area.right <= 3)).toBe(true);
  });
});

describe('merged cells', () => {
  // The merge is drawn from its first cell, so that cell carries the sides of the merge.
  const merge = { top: 3, left: 3, bottom: 4, right: 4 };
  const merged = () => sheet({ merges: [merge] });

  test('at the edge of the selection get the outer sides', () => {
    const given = merged();
    given.write(square, 'outer');
    expect([given.edge(3, 3, 'bottom'), given.edge(3, 3, 'right'), given.edge(3, 3, 'top')]).toEqual([THIN, THIN, undefined]);
  });

  test('keep the sides a choice leaves out', () => {
    const given = merged();
    given.write(merge, 'bottom', RED);
    given.write(square, 'horizontal');
    expect([given.edge(3, 3, 'top'), given.edge(3, 3, 'bottom')]).toEqual([THIN, RED]);
  });

  test('beside the selection lose the side that faces it', () => {
    const given = merged();
    given.write(merge, 'outer');
    given.write(cell(5, 4), 'top', RED);
    given.write(cell(4, 5), 'none');
    expect([given.edge(3, 3, 'bottom'), given.edge(3, 3, 'right'), given.edge(3, 3, 'top')]).toEqual([undefined, undefined, THIN]);
  });
});

describe('the number of writes', () => {
  test.each<BorderChoice>(['all', 'inner', 'horizontal', 'vertical', 'outer', 'top', 'left', 'none'])(
    'follows the edges of the area for %s, not its cells',
    (choice) => {
      const large = sheet({ rows: 1000, cols: 26 });
      const writes = (area: Area) => borderWrites(large.read, area, choice, THIN).length;
      expect(writes({ top: 2, left: 2, bottom: 900, right: 20 })).toBe(writes(square));
      expect(writes(square)).toBeLessThanOrEqual(8);
    },
  );
});

describe('whole rows and columns', () => {
  const rows = { top: 2, left: 1, bottom: 4, right: 8 };
  const cols = { top: 1, left: 2, bottom: 10, right: 4 };
  /** A write that is neither whole lines nor a strip one line wide goes on every cell. */
  const onEachCell = (area: Area) => !(area.left === 1 && area.right === 8) && !(area.top === 1 && area.bottom === 10) && area.left !== area.right && area.top !== area.bottom;

  test.each<BorderChoice>(['all', 'inner', 'horizontal', 'vertical', 'outer', 'left', 'top', 'none'])('%s is set on the lines', (choice) => {
    for (const area of [rows, cols, { top: 1, left: 1, bottom: 10, right: 8 }]) {
      expect(borderWrites(sheet().read, area, choice, THIN).filter((write) => onEachCell(write.area))).toEqual([]);
    }
  });

  test.each<[string, BorderChoice, Area]>([
    ['rows', 'vertical', rows],
    ['columns', 'horizontal', cols],
  ])('lines across whole %s leave the sheet\'s own edges as they were', (_, choice, area) => {
    const given = sheet();
    const outer = choice === 'vertical' ? cell(3, 1) : cell(1, 3);
    const side = choice === 'vertical' ? 'left' : 'top';
    given.write(outer, side, RED);
    given.write(area, choice);
    expect(given.edge(outer.top, outer.left, side)).toEqual(RED);
    const bare = choice === 'vertical' ? given.edge(2, 1, side) : given.edge(1, 2, side);
    expect(bare).toBeUndefined();
    const inner = choice === 'vertical' ? given.edge(3, 2, 'left') : given.edge(2, 3, 'top');
    expect(inner).toEqual(THIN);
  });
});
