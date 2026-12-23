import { describe, expect, it } from 'bun:test';
import { describeClip } from '../describeClip';
import { planPaste, type PasteLimits } from '../planPaste';
import type { Area, ClipTable } from '../types';

const sheet: PasteLimits = { rows: 10, cols: 5, merges: [] };
const table = (rows: number, cols: number, extra: Partial<ClipTable> = {}): ClipTable => ({
  rows, cols, merges: [],
  cells: new Map(Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) =>
    [`${r + 1}:${c + 1}`, { text: `${r + 1}${c + 1}` }] as const)).flat()),
  ...extra,
});
const cell = (row: number, col: number): Area => ({ top: row, left: col, bottom: row, right: col });
const planned = (...args: Parameters<typeof planPaste>) => {
  const plan = planPaste(...args);
  if (!plan.ok) throw new Error(plan.reason);
  return plan;
};
const written = (...args: Parameters<typeof planPaste>) =>
  [...planned(...args).cells()].map((c) => `${c.row},${c.col}=${c.cell?.text ?? '-'}`);

describe('planPaste', () => {
  it('starts at the top left corner of the target', () => {
    expect(planned(table(2, 2), cell(3, 2), sheet).area).toEqual({ top: 3, left: 2, bottom: 4, right: 3 });
    expect(written(table(1, 2), cell(3, 2), sheet)).toEqual(['3,2=11', '3,3=12']);
  });

  it('repeats the table over a whole multiple, and only then', () => {
    expect(planned(table(2, 1), { top: 1, left: 1, bottom: 4, right: 3 }, sheet).area).toEqual({ top: 1, left: 1, bottom: 4, right: 3 });
    expect(written(table(1, 2), { top: 1, left: 1, bottom: 2, right: 4 }, sheet))
      .toEqual(['1,1=11', '1,2=12', '1,3=11', '1,4=12', '2,1=11', '2,2=12', '2,3=11', '2,4=12']);
    expect(planned(table(2, 2), { top: 1, left: 1, bottom: 4, right: 3 }, sheet).area).toEqual({ top: 1, left: 1, bottom: 2, right: 2 });
  });

  it('fills the whole target with one cell', () => {
    expect(written(table(1, 1), { top: 2, left: 2, bottom: 3, right: 3 }, sheet)).toEqual(['2,2=11', '2,3=11', '3,2=11', '3,3=11']);
  });

  it('yields an empty place as a cell to clear, with its place in the table', () => {
    const holed = table(1, 2, { cells: new Map([['1:2', { text: 'b' }]]) });
    expect([...planned(holed, cell(1, 1), sheet).cells()]).toEqual([
      { row: 1, col: 1, tableRow: 1, tableCol: 1, cell: undefined },
      { row: 1, col: 2, tableRow: 1, tableCol: 2, cell: { text: 'b' } },
    ]);
  });

  it('says how many rows and columns are missing', () => {
    expect(planned(table(3, 3), cell(10, 4), sheet)).toMatchObject({ missingRows: 2, missingCols: 1 });
    expect(planned(table(1, 1), cell(1, 1), sheet)).toMatchObject({ missingRows: 0, missingCols: 0 });
  });

  it('says which merges to make and to remove', () => {
    const merged = table(2, 2, { merges: [{ top: 1, left: 1, bottom: 1, right: 2 }] });
    const has = { ...sheet, merges: [{ top: 2, left: 2, bottom: 3, right: 4 }, { top: 8, left: 1, bottom: 8, right: 2 }] };
    const plan = planned(merged, { top: 1, left: 1, bottom: 4, right: 2 }, has);
    expect(plan.addMerges).toEqual([{ top: 1, left: 1, bottom: 1, right: 2 }, { top: 3, left: 1, bottom: 3, right: 2 }]);
    expect(plan.removeMerges).toEqual([has.merges[0]]);
  });

  it('keeps a merged cell that one value is pasted into', () => {
    const merge = { top: 2, left: 2, bottom: 3, right: 3 };
    const plan = planned(table(1, 1), merge, { ...sheet, merges: [merge] });
    expect([plan.removeMerges, plan.addMerges, [...plan.cells()].map((c) => [c.row, c.col])]).toEqual([[], [], [[2, 2]]]);
  });

  it('refuses what passes a limit before anything is built', () => {
    const reason = (...args: Parameters<typeof planPaste>) => {
      const plan = planPaste(...args);
      return plan.ok ? 'ok' : plan.reason;
    };
    expect(reason(table(2, 1), cell(200_000, 1), sheet)).toBe('rows');
    expect(reason(table(1, 2), cell(1, 16_384), sheet)).toBe('columns');
    expect(reason(table(1, 1), { top: 1, left: 1, bottom: 200_000, right: 16_384 }, sheet)).toBe('cells');
    expect(reason(table(1, 1), { top: 1, left: 1, bottom: 500, right: 500 }, sheet)).toBe('ok');
    expect(reason(table(1, 1), { top: 1, left: 1, bottom: 501, right: 500 }, sheet)).toBe('cells');
    const merged = table(1, 2, { merges: [{ top: 1, left: 1, bottom: 1, right: 2 }] });
    expect(reason(merged, { top: 1, left: 1, bottom: 20_000, right: 2 }, sheet)).toBe('merges');
    expect(reason(table(2, 2), cell(1, 1), { ...sheet, maxCells: 3 })).toBe('cells');
  });
});

describe('describeClip', () => {
  it('counts what is there and names what was dropped', () => {
    const clip = table(2, 2, {
      cells: new Map([
        ['1:1', { text: '1' }],
        ['1:2', { text: '2', stored: '=1+1', formula: '=1+1' }],
        ['2:1', { text: '3', r1c1: '=RC' }],
        ['2:2', { text: '', stored: { f: '=1', to: 'a:b' } }],
      ]),
      dropped: ['images'],
    });
    expect(describeClip(clip)).toEqual({ cells: 4, rows: 2, cols: 2, formulas: 3, dropped: ['images'] });
    expect(describeClip(table(1, 1))).toEqual({ cells: 1, rows: 1, cols: 1, formulas: 0, dropped: [] });
  });
});
