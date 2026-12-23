import { describe, expect, it } from 'bun:test';
import { anchorOf, growToMerges, selectAll, selectCell, selectCols, selectRange, selectRows } from '../selection';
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
