/** What the name box shows for a selection, and what it takes to go somewhere. */
import { columnName } from '../grid/columnName';
import { mergeAt, sameArea } from '../grid/selection';
import type { Area, GridSelection, Pos } from '../grid/types';
import type { SheetView } from '../model/types';

const nameOf = (row: number, col: number) => `${columnName(col)}${row}`;

export function selectionName(view: SheetView, { active, area }: GridSelection): string {
  const merge = mergeAt(view.merges, active.row, active.col);
  const single = merge ? sameArea(merge, area) : area.top === area.bottom && area.left === area.right;
  return single ? nameOf(active.row, active.col) : `${nameOf(area.top, area.left)}:${nameOf(area.bottom, area.right)}`;
}

const REFERENCE = /^\s*(?:(?:'((?:[^']|'')+)'|([^'!]+))!)?\$?([a-z]{1,3})\$?(\d{1,7})(?::\$?([a-z]{1,3})\$?(\d{1,7}))?\s*$/i;

const columnNumber = (letters: string): number =>
  [...letters.toUpperCase()].reduce((number, letter) => number * 26 + letter.charCodeAt(0) - 64, 0);

export interface Target {
  sheet: string | null;
  from: Pos;
  to: Pos;
}

/** `B20`, `Sheet2!A1:C3` or `'My sheet'!A1`; null when it is none of these. */
export function parseReference(text: string): Target | null {
  const match = REFERENCE.exec(text);
  if (!match) return null;
  const [, quoted, plain, col, row, toCol, toRow] = match;
  const from = { row: Number(row), col: columnNumber(col) };
  return {
    sheet: quoted?.replaceAll("''", "'") ?? plain?.trim() ?? null,
    from,
    to: toCol ? { row: Number(toRow), col: columnNumber(toCol) } : from,
  };
}

export const fits = (area: Area, view: SheetView): boolean =>
  area.top >= 1 && area.left >= 1 && area.bottom <= view.rowCount && area.right <= view.colCount;
