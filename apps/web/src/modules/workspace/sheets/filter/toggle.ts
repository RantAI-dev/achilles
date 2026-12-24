/** Puts a filter on the open sheet, around what is selected, or takes the one there is away. */
import type { KeyboardEvent } from 'react';
import { mergeAt, areaOf } from '../grid/selection';
import type { Area, GridSelection } from '../grid/types';
import type { SheetView } from '../model/types';
import type { Controller } from '../screen/controller';

export const NOTHING_TO_FILTER = 'There is nothing to filter';

/** The block of cells the area is among, up to an empty row and an empty column on each side. */
function blockAround(view: SheetView, start: Area): Area | null {
  let { top, left, bottom, right } = start;
  const filled = (row: number, col: number) => view.cellAt(row, col) !== undefined;
  const inRow = (row: number) => {
    for (let col = Math.max(1, left - 1); col <= Math.min(view.colCount, right + 1); col += 1) if (filled(row, col)) return true;
    return false;
  };
  const inCol = (col: number) => {
    for (let row = Math.max(1, top - 1); row <= Math.min(view.rowCount, bottom + 1); row += 1) if (filled(row, col)) return true;
    return false;
  };
  for (let grew = true; grew; ) {
    const before = [top, left, bottom, right].join();
    // Each side goes as far as it can at once: a column is as long as the block, which may be long.
    while (top > 1 && inRow(top - 1)) top -= 1;
    while (bottom < view.rowCount && inRow(bottom + 1)) bottom += 1;
    while (left > 1 && inCol(left - 1)) left -= 1;
    while (right < view.colCount && inCol(right + 1)) right += 1;
    grew = before !== [top, left, bottom, right].join();
  }
  return top === bottom && left === right && !filled(top, left) ? null : { top, left, bottom, right };
}

/** The range a new filter takes, its first row the header, and whether rows added below belong to it. */
function filterRange(view: SheetView, { area, active, whole }: GridSelection): { area: Area; open: boolean } | null {
  const cell = mergeAt(view.merges, active.row, active.col) ?? areaOf(active, active);
  if (!whole && area.top === cell.top && area.bottom === cell.bottom) {
    const block = blockAround(view, cell);
    return block && { area: block, open: true };
  }
  if (!whole) return { area, open: false };
  // Whole lines stop where the sheet's content does.
  const used = view.usedArea();
  if (!used) return null;
  const downward = whole !== 'rows';
  const clipped = {
    top: downward ? Math.max(area.top, used.top) : area.top,
    left: Math.max(area.left, used.left),
    bottom: downward ? Math.min(area.bottom, used.bottom) : area.bottom,
    right: Math.min(area.right, used.right),
  };
  return clipped.left > clipped.right || clipped.top > clipped.bottom ? null : { area: clipped, open: downward };
}

export function toggleFilter(c: Controller): void {
  const view = c.view();
  const { actions } = c.workbook!.model;
  if (view.filter()) return c.run(() => actions.setFilter(view.id, null), 'cell');
  const found = filterRange(view, c.selection());
  if (!found) return c.say(NOTHING_TO_FILTER, 'cell');
  c.run(() => actions.setFilter(view.id, found.area, found.open), 'cell');
}

/** Ctrl+Shift+L, by `code` so that it is the same on every keyboard. */
export function filterKey(c: Controller, { code, ctrlKey, metaKey, shiftKey, altKey }: KeyboardEvent) {
  const pressed = code === 'KeyL' && shiftKey && (ctrlKey || metaKey) && !altKey;
  return pressed && c.canFilter ? toggleFilter : undefined;
}
