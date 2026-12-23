import type { Axis } from './axisGeometry';
import { mergeIndex } from './mergeIndex';
import type { AfterCommit, Area, GridSelection, Pos } from './types';

/** What moving and selecting need to know about a sheet. */
export interface SheetModel {
  rows: Axis;
  cols: Axis;
  merges: readonly Area[];
  frozenRows: number;
  frozenCols: number;
  /** What the cell shows; '' for an empty one. */
  text(row: number, col: number): string;
  lastUsed?(): Pos;
}

export function areaOf(a: Pos, b: Pos): Area {
  return {
    top: Math.min(a.row, b.row),
    left: Math.min(a.col, b.col),
    bottom: Math.max(a.row, b.row),
    right: Math.max(a.col, b.col),
  };
}

export const contains = (area: Area, row: number, col: number): boolean =>
  row >= area.top && row <= area.bottom && col >= area.left && col <= area.right;

export const sameArea = (a: Area, b: Area): boolean =>
  a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right;

export const mergeAt = (merges: readonly Area[], row: number, col: number): Area | undefined =>
  mergeIndex(merges).at(row, col);

/** The cell that holds a merge's content, or the cell itself. */
export function anchorOf(merges: readonly Area[], pos: Pos): Pos {
  const merge = mergeAt(merges, pos.row, pos.col);
  return merge ? { row: merge.top, col: merge.left } : pos;
}

export const growToMerges = (area: Area, merges: readonly Area[]): Area => mergeIndex(merges).grow(area);

export function selectRange(merges: readonly Area[], from: Pos, to: Pos): GridSelection {
  const anchor = anchorOf(merges, from);
  return { active: anchor, anchor, area: growToMerges(areaOf(anchor, to), merges), whole: null };
}

export const selectCell = (merges: readonly Area[], pos: Pos): GridSelection => selectRange(merges, pos, pos);

function selectWhole(sheet: SheetModel, active: Pos, area: Area, whole: GridSelection['whole']): GridSelection {
  return { active, anchor: active, area: growToMerges(area, sheet.merges), whole };
}

/** `from` is where the gesture started and keeps the active cell. */
export function selectRows(sheet: SheetModel, from: number, to: number): GridSelection {
  const active = { row: from, col: sheet.cols.first() };
  const area = { top: Math.min(from, to), bottom: Math.max(from, to), left: 1, right: sheet.cols.count };
  return selectWhole(sheet, active, area, 'rows');
}

export function selectCols(sheet: SheetModel, from: number, to: number): GridSelection {
  const active = { row: sheet.rows.first(), col: from };
  const area = { top: 1, bottom: sheet.rows.count, left: Math.min(from, to), right: Math.max(from, to) };
  return selectWhole(sheet, active, area, 'cols');
}

export function selectAll(sheet: SheetModel, active?: Pos): GridSelection {
  const area = { top: 1, left: 1, bottom: sheet.rows.count, right: sheet.cols.count };
  return selectWhole(sheet, active ?? { row: sheet.rows.first(), col: sheet.cols.first() }, area, 'all');
}

/**
 * The corner of the area that moves when the selection grows: on each axis the side further from the
 * anchor, or from the merge that holds it. Where neither is further, the side `toward` the key.
 */
export function leadOf({ anchor, area }: GridSelection, merges: readonly Area[], toward?: AfterCommit): Pos {
  const box = mergeAt(merges, anchor.row, anchor.col) ?? areaOf(anchor, anchor);
  const pick = (low: number, high: number, from: number, to: number, back: boolean) => {
    const under = from - low;
    const over = high - to;
    if (under === over) return back ? low : high;
    return under > over ? low : high;
  };
  return {
    row: pick(area.top, area.bottom, box.top, box.bottom, toward === 'up'),
    col: pick(area.left, area.right, box.left, box.right, toward === 'left'),
  };
}
