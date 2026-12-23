/** Where the movement keys lead: the edge of a filled block, a page, the walk through a range. */
import type { Axis } from './axisGeometry';
import { anchorOf, mergeAt, sameArea, growToMerges, type SheetModel } from './selection';
import type { AfterCommit, Area, GridSelection, Pos } from './types';

export type Direction = Exclude<AfterCommit, 'stay'>;

/** Above this many cells a source without `lastUsed` is not searched for where its content ends. */
const SEARCH_LIMIT = 1_000_000;

export const stepDown = (axis: Axis, index: number, sign: number) => (sign > 0 ? axis.next(index) : axis.prev(index));

const tooLargeToSearch = ({ rows, cols }: SheetModel) => rows.count * cols.count > SEARCH_LIMIT;

/** The last index of a column or row that is worth looking at; 0 for none. */
function reachOf(sheet: SheetModel, vertical: boolean, line: number): number {
  if (!sheet.lastUsed) return tooLargeToSearch(sheet) ? 0 : (vertical ? sheet.rows : sheet.cols).count;
  const used = sheet.lastUsed();
  if (vertical) return line > used.col ? 0 : used.row;
  return line > used.row ? 0 : used.col;
}

/**
 * As Ctrl+arrow in Excel: the end of the filled run, else the next filled index, else the end.
 * `line` is the column that is moved along, or the row.
 */
export function blockEdge(sheet: SheetModel, vertical: boolean, line: number, start: number, sign: number): number {
  const axis = vertical ? sheet.rows : sheet.cols;
  const filled = (index: number) => (vertical ? sheet.text(index, line) : sheet.text(line, index)) !== '';
  let index = stepDown(axis, start, sign);
  if (index === start) return start;
  const inRun = filled(start) && filled(index);
  if (!inRun) {
    const reach = reachOf(sheet, vertical, line);
    const before = reach < 1 || axis.sizeOf(reach) > 0 ? reach : axis.prev(reach);
    const under = before >= 1 && axis.sizeOf(before) > 0 ? before : axis.first();
    while (!filled(index)) {
      // Nothing is looked for past `reach`, so what lies between is skipped.
      const next = index <= reach ? stepDown(axis, index, sign) : sign > 0 ? axis.last() : under;
      if (next === index) break;
      index = next;
    }
    return index;
  }
  for (;;) {
    const next = stepDown(axis, index, sign);
    if (next === index || !filled(next)) return index;
    index = next;
  }
}

/** One step in a direction, over a merge as over one cell; `jump` goes to the block's edge. */
export function step(sheet: SheetModel, from: Pos, direction: Direction, jump = false): Pos {
  const vertical = direction === 'up' || direction === 'down';
  const sign = direction === 'down' || direction === 'right' ? 1 : -1;
  const merge = mergeAt(sheet.merges, from.row, from.col);
  const box: Area = merge ?? { top: from.row, bottom: from.row, left: from.col, right: from.col };
  const axis = vertical ? sheet.rows : sheet.cols;
  const edge = vertical ? (sign > 0 ? box.bottom : box.top) : sign > 0 ? box.right : box.left;
  const to = jump ? blockEdge(sheet, vertical, vertical ? from.col : from.row, edge, sign) : stepDown(axis, edge, sign);
  if (to === edge) return from;
  return vertical ? { row: to, col: from.col } : { row: from.row, col: to };
}

export function pageStep(axis: Axis, from: number, sign: number, extent: number): number {
  const to = axis.indexAt(axis.offsetOf(from) + sign * extent);
  return to === from ? stepDown(axis, from, sign) : to;
}

export function lastFilledCol(sheet: SheetModel, row: number): number {
  for (let col = sheet.cols.last(); ; col = sheet.cols.prev(col)) {
    if (sheet.text(row, col) !== '') return col;
    if (sheet.cols.prev(col) === col) return sheet.cols.last();
  }
}

export function lastCell(sheet: SheetModel): Pos {
  if (sheet.lastUsed) return sheet.lastUsed();
  const { rows, cols } = sheet;
  const end = { row: rows.last(), col: cols.last() };
  if (tooLargeToSearch(sheet)) return end;
  let lastRow = 0;
  let lastCol = 0;
  for (let row = 1; row <= rows.count; row++) {
    for (let col = 1; col <= cols.count; col++) {
      if (sheet.text(row, col) === '') continue;
      lastRow = row;
      lastCol = Math.max(lastCol, col);
    }
  }
  return lastRow ? { row: lastRow, col: lastCol } : end;
}

export const isRange = (sheet: SheetModel, { active, area }: GridSelection): boolean =>
  !sameArea(area, growToMerges({ top: active.row, bottom: active.row, left: active.col, right: active.col }, sheet.merges));

/** The next cell of a selected range in reading order (`rowsFirst`) or column order. */
export function walkRange(sheet: SheetModel, selection: GridSelection, sign: number, rowsFirst: boolean): Pos {
  const { area } = selection;
  const lines = rowsFirst
    ? { outer: sheet.rows, inner: sheet.cols, from: area.top, to: area.bottom, start: area.left, end: area.right }
    : { outer: sheet.cols, inner: sheet.rows, from: area.left, to: area.right, start: area.top, end: area.bottom };
  const firstShown = (axis: Axis, from: number) => (axis.sizeOf(from) > 0 ? from : axis.next(from));
  const lastShown = (axis: Axis, to: number) => (axis.sizeOf(to) > 0 ? to : axis.prev(to));
  /** The neighbour inside [low, high], or undefined past its end. */
  const within = (axis: Axis, index: number, low: number, high: number) => {
    const next = stepDown(axis, index, sign);
    return next === index || next < low || next > high ? undefined : next;
  };
  const begin = sign > 0 ? firstShown : lastShown;
  const hasShown = (axis: Axis, low: number, high: number) => {
    const first = firstShown(axis, low);
    return axis.sizeOf(first) > 0 && first <= high;
  };
  // A range with every row or column hidden has nowhere to walk, and the walk would leave it.
  if (!hasShown(sheet.rows, area.top, area.bottom) || !hasShown(sheet.cols, area.left, area.right)) return selection.active;
  let pos = selection.active;
  let line = rowsFirst ? pos.row : pos.col;
  let index = rowsFirst ? pos.col : pos.row;
  const limit = (area.bottom - area.top + 1) * (area.right - area.left + 1);
  for (let tries = 0; tries < limit; tries++) {
    const along = within(lines.inner, index, lines.start, lines.end);
    if (along !== undefined) index = along;
    else {
      index = begin(lines.inner, sign > 0 ? lines.start : lines.end);
      line = within(lines.outer, line, lines.from, lines.to) ?? begin(lines.outer, sign > 0 ? lines.from : lines.to);
    }
    pos = rowsFirst ? { row: line, col: index } : { row: index, col: line };
    const anchor = anchorOf(sheet.merges, pos);
    // A merge is one stop, at the cell that holds it.
    if (anchor.row === pos.row && anchor.col === pos.col) return pos;
  }
  return selection.active;
}
