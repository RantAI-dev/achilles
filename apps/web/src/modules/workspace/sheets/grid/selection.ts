import type { Axis } from './axisGeometry';
import type { Area, GridSelection, Pos } from './types';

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

export const intersects = (a: Area, b: Area): boolean =>
  a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

export const sameArea = (a: Area, b: Area): boolean =>
  a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right;

export const mergeAt = (merges: readonly Area[], row: number, col: number): Area | undefined =>
  merges.find((merge) => contains(merge, row, col));

/** The cell that holds a merge's content, or the cell itself. */
export function anchorOf(merges: readonly Area[], pos: Pos): Pos {
  const merge = mergeAt(merges, pos.row, pos.col);
  return merge ? { row: merge.top, col: merge.left } : pos;
}

export function growToMerges(area: Area, merges: readonly Area[]): Area {
  let grown = area;
  for (let again = true; again; ) {
    again = false;
    for (const merge of merges) {
      if (!intersects(grown, merge)) continue;
      const next = {
        top: Math.min(grown.top, merge.top),
        left: Math.min(grown.left, merge.left),
        bottom: Math.max(grown.bottom, merge.bottom),
        right: Math.max(grown.right, merge.right),
      };
      if (!sameArea(next, grown)) {
        grown = next;
        again = true;
      }
    }
  }
  return grown;
}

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

/** The corner of the area that moves when the selection grows: the one away from the anchor. */
export function leadOf({ anchor, area }: GridSelection): Pos {
  return {
    row: anchor.row - area.top > area.bottom - anchor.row ? area.top : area.bottom,
    col: anchor.col - area.left > area.right - anchor.col ? area.left : area.right,
  };
}
