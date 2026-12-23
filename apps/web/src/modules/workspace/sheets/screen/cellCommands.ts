/** What keys do to the selected cells. */
import { anchorOf, contains } from '../grid/selection';
import type { Area, GridShortcut } from '../grid/types';
import type { Controller } from './controller';

/** Empties the cells that hold something; their styles stay. */
export function clearContents(c: Controller, area: Area): void {
  const { model } = c.workbook!;
  const view = c.view();
  const held = model.raw.sheets.get(view.id)!.cells;
  const cells: [number, number, null][] = [];
  // A cell under a merge is not part of the grid, so it is not the person's to clear.
  const take = (row: number, col: number) => void (view.cellAt(row, col) !== undefined && cells.push([row, col, null]));
  // The smaller of the two is walked: the places of the area, or the cells of the sheet.
  if ((area.bottom - area.top + 1) * (area.right - area.left + 1) <= held.size) {
    for (let row = area.top; row <= area.bottom; row += 1) {
      for (let col = area.left; col <= area.right; col += 1) take(row, col);
    }
  } else {
    for (const key of held.keys()) {
      const [rowId, colId] = key.split(':');
      const row = view.rowOf(rowId);
      const col = view.colOf(colId);
      if (row !== null && col !== null && contains(area, row, col)) take(row, col);
    }
  }
  if (cells.length > 0) c.run(() => model.actions.setCells(view.id, cells), 'cell');
}

/** On unless the active cell has it already. */
export function toggleStyle(c: Controller, name: GridShortcut): void {
  const view = c.view();
  const { active, area } = c.selection();
  const anchor = anchorOf(view.merges, active);
  const on = !view.styleAt(anchor.row, anchor.col)?.[name];
  c.run(() => c.workbook!.model.actions.setStyle(view.id, area, { [name]: on ? true : null }), 'cell');
}
