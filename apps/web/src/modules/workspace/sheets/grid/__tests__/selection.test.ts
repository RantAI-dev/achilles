import { describe, expect, it } from 'bun:test';
import { anchorOf, growToMerges, mergeAt, selectAll, selectCell, selectCols, selectRange, selectRows } from '../selection';
import type { Area } from '../types';
import { model } from './sheetModel';

const merges = [
  { top: 2, left: 2, bottom: 3, right: 3 },
  { top: 3, left: 4, bottom: 5, right: 4 },
];

describe('growToMerges', () => {
  it('grows until every cut merge is whole, also one reached only by growing', () => {
    expect(growToMerges({ top: 1, left: 1, bottom: 2, right: 2 }, merges)).toEqual({ top: 1, left: 1, bottom: 3, right: 3 });
    expect(growToMerges({ top: 3, left: 3, bottom: 3, right: 4 }, merges)).toEqual({ top: 2, left: 2, bottom: 5, right: 4 });
  });

  it('leaves an area that cuts nothing', () => {
    expect(growToMerges({ top: 6, left: 1, bottom: 7, right: 2 }, merges)).toEqual({ top: 6, left: 1, bottom: 7, right: 2 });
  });
});

describe('selections', () => {
  const sheet = model({ merges, hiddenRows: [1], hiddenCols: [1] });

  it('puts a cell inside a merge on the merge', () => {
    expect(anchorOf(merges, { row: 3, col: 3 })).toEqual({ row: 2, col: 2 });
    expect(selectCell(merges, { row: 3, col: 3 })).toEqual({
      active: { row: 2, col: 2 },
      anchor: { row: 2, col: 2 },
      area: { top: 2, left: 2, bottom: 3, right: 3 },
      whole: null,
    });
  });

  it('keeps the start of a range as the active cell', () => {
    const range = selectRange(merges, { row: 7, col: 5 }, { row: 6, col: 2 });
    expect(range.active).toEqual({ row: 7, col: 5 });
    expect(range.anchor).toEqual({ row: 7, col: 5 });
    expect(range.area).toEqual({ top: 6, left: 2, bottom: 7, right: 5 });
  });

  it('selects whole rows and columns with a visible active cell', () => {
    expect(selectRows(sheet, 9, 8)).toEqual({
      active: { row: 9, col: 2 },
      anchor: { row: 9, col: 2 },
      area: { top: 8, left: 1, bottom: 9, right: 26 },
      whole: 'rows',
    });
    expect(selectCols(sheet, 6, 7)).toEqual({
      active: { row: 2, col: 6 },
      anchor: { row: 2, col: 6 },
      area: { top: 1, left: 6, bottom: 100, right: 7 },
      whole: 'cols',
    });
  });

  it('grows whole rows that cut a merge', () => {
    expect(selectRows(sheet, 3, 3).area).toEqual({ top: 2, left: 1, bottom: 5, right: 26 });
  });

  it('selects all', () => {
    expect(selectAll(sheet).area).toEqual({ top: 1, left: 1, bottom: 100, right: 26 });
    expect(selectAll(sheet).whole).toBe('all');
  });
});

describe('many merges', () => {
  /** A merge in each block of 5 by 7 cells, in a scattered order. */
  const scattered = Array.from({ length: 900 }, (_, i) => {
    const block = (i * 77) % 900;
    const top = 1 + Math.floor(block / 30) * 5 + (block % 3);
    const left = 1 + (block % 30) * 7 + (block % 2);
    return { top, left, bottom: top + (block % 3), right: left + (block % 4) };
  });
  const cuts = (a: Area, b: Area) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

  it('finds the same merge at every cell as a search through the list', () => {
    for (let row = 1; row <= 40; row++) {
      for (let col = 1; col <= 60; col++) {
        const found = scattered.find((m) => cuts(m, { top: row, bottom: row, left: col, right: col }));
        expect(mergeAt(scattered, row, col)).toBe(found);
      }
    }
  });

  it('grows an area until it cuts none of them', () => {
    const chain = Array.from({ length: 40 }, (_, i) => ({ top: 1 + i * 2, bottom: 3 + i * 2 - (i % 2), left: 1 + i, right: 2 + i }));
    for (const merges of [scattered, chain]) {
      for (let seed = 1; seed <= 200; seed++) {
        const top = 1 + ((seed * 13) % 60);
        const left = 1 + ((seed * 29) % 40);
        const area = { top, left, bottom: top + (seed % 7), right: left + (seed % 11) };
        const grown = growToMerges(area, merges);
        const whole = (m: Area) => m.top >= grown.top && m.left >= grown.left && m.bottom <= grown.bottom && m.right <= grown.right;
        expect(merges.every((m) => !cuts(m, grown) || whole(m))).toBe(true);
        let expected = area;
        for (let before; before !== expected; ) {
          before = expected;
          for (const m of merges) {
            if (!cuts(m, expected)) continue;
            const next = {
              top: Math.min(expected.top, m.top),
              left: Math.min(expected.left, m.left),
              bottom: Math.max(expected.bottom, m.bottom),
              right: Math.max(expected.right, m.right),
            };
            if (next.top !== expected.top || next.left !== expected.left || next.bottom !== expected.bottom || next.right !== expected.right) expected = next;
          }
        }
        expect(grown).toEqual(expected);
      }
    }
  });
});
