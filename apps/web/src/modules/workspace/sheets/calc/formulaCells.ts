import { isPlain } from './provisional';
import type { CalcChange, CalcSheet, CalcState } from './types';

/** The rows or the columns of a sheet: every id listed, and the deleted ones. */
interface Axis {
  ids: Set<string>;
  deleted: Set<string>;
}
interface Shape {
  rows: Axis;
  cols: Axis;
}

const shapeOf = (sheet: Pick<CalcSheet, 'rows' | 'cols' | 'deletedRows' | 'deletedCols'>): Shape => ({
  rows: { ids: new Set(sheet.rows), deleted: new Set(sheet.deletedRows) },
  cols: { ids: new Set(sheet.cols), deleted: new Set(sheet.deletedCols) },
});

/** Whether an id that was there is not any more. */
function anyGone(before: Axis, after: Axis): boolean {
  for (const id of after.deleted) if (!before.deleted.has(id)) return true;
  for (const id of before.ids) if (!after.ids.has(id) && !before.deleted.has(id)) return true;
  return false;
}

const listed = (axis: Axis, id: string) => !axis.deleted.has(id) && (axis.ids.size === 0 || axis.ids.has(id));

/** Whether the cell's row and column are there. A formula in a removed one does not count until it is back. */
function there(shape: Shape | undefined, key: string): boolean {
  if (!shape) return true;
  const [row, col] = key.split(':');
  return listed(shape.rows, row) && listed(shape.cols, col);
}

/** Which cells hold a formula, to tell the changes that may free the engine from one that stops it. */
export class FormulaCells {
  private cells = new Map<string, Set<string>>();
  private shapes = new Map<string, Shape>();
  private order: string[] = [];

  load({ book, sheets }: CalcState): void {
    this.order = [...book.order];
    this.shapes = new Map(sheets.map(([id, sheet]) => [id, shapeOf(sheet)]));
    this.cells = new Map(sheets.map(([id, sheet]) => [id, new Set(sheet.cells.filter(([, cell]) => !isPlain(cell)).map(([key]) => key))]));
  }

  /** Takes in a change; true when it sets, clears or takes away a formula. */
  note(change: CalcChange): boolean {
    if (change.kind === 'cellStyles') return false;
    if (change.kind === 'book') {
      const next = new Set(change.value.order);
      let taken = false;
      for (const id of this.order) {
        if (next.has(id)) continue;
        const shape = this.shapes.get(id);
        for (const key of this.cells.get(id) ?? []) if (there(shape, key)) taken = true;
      }
      this.order = [...change.value.order];
      return taken;
    }

    const formulas = this.cells.get(change.sheet) ?? new Set<string>();
    this.cells.set(change.sheet, formulas);
    let touched = false;
    if (change.kind === 'cells') {
      const shape = this.shapes.get(change.sheet);
      for (const [key, cell] of change.set) {
        const formula = cell !== null && !isPlain(cell);
        if ((formula || formulas.has(key)) && there(shape, key)) touched = true;
        if (formula) formulas.add(key);
        else formulas.delete(key);
      }
      return touched;
    }

    const before = this.shapes.get(change.sheet);
    const after = shapeOf(change.value);
    this.shapes.set(change.sheet, after);
    if (!before) return false;
    // Only when something went away: a resize or a rename must not walk every formula.
    if (!anyGone(before.rows, after.rows) && !anyGone(before.cols, after.cols)) return false;
    for (const key of formulas) if (there(before, key) && !there(after, key)) return true;
    return false;
  }
}
