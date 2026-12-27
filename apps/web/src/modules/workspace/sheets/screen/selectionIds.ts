/** A selection kept by row and column ids, so that it stays on its cells when others change the axes. */
import { areaOf, growToMerges } from '../grid/selection';
import type { GridSelection, Pos } from '../grid/types';
import type { Reach, SheetView } from '../model/types';

type Ids = [row: string | undefined, col: string | undefined];

export interface IdSelection {
  active: Ids;
  anchor: Ids;
  first: Ids;
  last: Ids;
  /** The positions it was made at, for ids the document no longer lists. */
  at: GridSelection;
}

export function toIds(view: SheetView, at: GridSelection): IdSelection {
  const ids = (row: number, col: number): Ids => [view.rowAt(row), view.colAt(col)];
  return {
    active: ids(at.active.row, at.active.col),
    anchor: ids(at.anchor.row, at.anchor.col),
    first: ids(at.area.top, at.area.left),
    last: ids(at.area.bottom, at.area.right),
    at,
  };
}

/** The place of a line, or of the one after it when it was deleted. */
function place(number: number | null, reach: Reach | null, before: number, count: number): number {
  const found = number ?? (reach ? reach.before + 1 : before);
  return Math.max(1, Math.min(found, count));
}

export function toPositions(view: SheetView, held: IdSelection): GridSelection {
  const { rowCount, colCount } = view;
  const pos = ([row, col]: Ids, before: Pos): Pos => ({
    row: place(row === undefined ? null : view.rowOf(row), row === undefined ? null : view.rowReach(row), before.row, rowCount),
    col: place(col === undefined ? null : view.colOf(col), col === undefined ? null : view.colReach(col), before.col, colCount),
  });
  const { whole, area: was } = held.at;
  const area = areaOf(pos(held.first, { row: was.top, col: was.left }), pos(held.last, { row: was.bottom, col: was.right }));
  if (whole === 'rows' || whole === 'all') Object.assign(area, { left: 1, right: Math.max(1, colCount) });
  if (whole === 'cols' || whole === 'all') Object.assign(area, { top: 1, bottom: Math.max(1, rowCount) });
  return {
    active: pos(held.active, held.at.active),
    anchor: pos(held.anchor, held.at.anchor),
    area: growToMerges(area, view.merges),
    whole,
  };
}

export const sameSelection = (a: GridSelection, b: GridSelection): boolean =>
  a.whole === b.whole &&
  a.active.row === b.active.row &&
  a.active.col === b.active.col &&
  a.anchor.row === b.anchor.row &&
  a.anchor.col === b.anchor.col &&
  a.area.top === b.area.top &&
  a.area.left === b.area.left &&
  a.area.bottom === b.area.bottom &&
  a.area.right === b.area.right;
