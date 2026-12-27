/** Putting a reference into a formula by clicking the grid. */
import { columnName } from '../grid/columnName';
import { anchorOf, mergeAt, sameArea } from '../grid/selection';
import type { Area } from '../grid/types';

const BEFORE = /[=+\-*/^&(,;:<>{]\s*$/;
const AFTER = /^[^A-Za-z0-9_$!'.:]|^$/;

/** Whether the caret of a formula stands where a reference can. */
export function canPoint(text: string, caret: number): boolean {
  if (!text.startsWith('=')) return false;
  const before = text.slice(0, caret);
  // Inside a text or a quoted sheet name nothing is a reference.
  if (before.split('"').length % 2 === 0 || before.split("'").length % 2 === 0) return false;
  return BEFORE.test(before) && AFTER.test(text.slice(caret));
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A name that reads as a cell or a line has to be quoted. */
const LIKE_A_CELL = /^([A-Za-z]{1,3}\d+|[Rr]\d*[Cc]\d*)$/;

export const quoted = (sheet: string) => (PLAIN_NAME.test(sheet) && !LIKE_A_CELL.test(sheet) ? sheet : `'${sheet.replaceAll("'", "''")}'`);

export function referenceTo(area: Area, size: { rowCount: number; colCount: number }, merges: readonly Area[], sheet?: string): string {
  const { top, left, bottom, right } = area;
  const prefix = sheet === undefined ? '' : `${quoted(sheet)}!`;
  const cell = (row: number, col: number) => `${columnName(col)}${row}`;
  const merge = mergeAt(merges, top, left);
  if ((top === bottom && left === right) || (merge && sameArea(merge, area))) {
    const anchor = anchorOf(merges, { row: top, col: left });
    return prefix + cell(anchor.row, anchor.col);
  }
  if (top === 1 && bottom === size.rowCount) return `${prefix}${columnName(left)}:${columnName(right)}`;
  if (left === 1 && right === size.colCount) return `${prefix}${top}:${bottom}`;
  return `${prefix}${cell(top, left)}:${cell(bottom, right)}`;
}
