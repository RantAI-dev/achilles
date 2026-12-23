/**
 * The cells of a cut, marked until they are pasted. The paste moves them only while they are still
 * the ones that were cut.
 */
import { canonical } from '../model/styles';
import type { Area, SheetView } from '../model/types';
import type { Controller } from '../screen/controller';
import type { AreaIds } from './lines';

export interface Cut {
  readonly sheet: string;
  /** False once the mark ended, whatever ended it. */
  readonly marked: boolean;
  /** True once the cells were moved. */
  readonly spent: boolean;
  /** Where the cells are now, or null when they are no longer what was cut. */
  intact(): Area | null;
  /** The area to outline, or null. */
  outline(): Area | null;
  end(): void;
  spend(): void;
}

/** Null when a line of the area is gone or another came between. */
function areaOf(view: SheetView, { rows, cols }: AreaIds): Area | null {
  const top = view.rowOf(rows[0]);
  const left = view.colOf(cols[0]);
  if (top === null || left === null) return null;
  if (!rows.every((id, i) => view.rowOf(id) === top + i) || !cols.every((id, i) => view.colOf(id) === left + i)) return null;
  return { top, left, bottom: top + rows.length - 1, right: left + cols.length - 1 };
}

/** All that a move takes along: contents, styles and merges, told apart by their place in the area. */
function printOf(view: SheetView, { top, left, bottom, right }: Area): string {
  const cells: unknown[] = [];
  for (let row = top; row <= bottom; row += 1) {
    for (let col = left; col <= right; col += 1) {
      const style = view.styleAt(row, col);
      cells.push([view.cellAt(row, col) ?? null, style ? canonical(style) : null]);
    }
  }
  const merges = view.merges
    .filter((m) => m.top <= bottom && m.bottom >= top && m.left <= right && m.right >= left)
    .map((m) => [m.top - top, m.left - left, m.bottom - top, m.right - left])
    .sort();
  return JSON.stringify([cells, merges]);
}

export function holdCut(c: Controller, sheet: string, ids: AreaIds): Cut {
  const { model } = c.workbook!;
  const area = () => (c.workbook?.model.raw.order.includes(sheet) ? areaOf(c.view(sheet), ids) : null);
  const first = area();
  const print = first && printOf(c.view(sheet), first);
  const intact = () => {
    const now = area();
    return now && printOf(c.view(sheet), now) === print ? now : null;
  };
  let marked = true;
  let spent = false;
  const offs: (() => void)[] = [];
  const end = () => {
    if (!marked) return;
    marked = false;
    // Before the emit, which would call back here.
    for (const off of offs.splice(0)) off();
    c.emit();
  };
  offs.push(
    model.subscribe((_, origin) => {
      if (origin === 'mine' && !intact()) end();
    }),
    c.signal.subscribe(() => {
      const { edit } = c.editing;
      if (edit?.sheet === sheet && ids.rows.includes(edit.row) && ids.cols.includes(edit.col)) end();
    }),
  );
  return {
    sheet,
    get marked() {
      return marked;
    },
    get spent() {
      return spent;
    },
    intact,
    outline: () => (marked && c.sheetId === sheet ? area() : null),
    end,
    spend() {
      spent = true;
      end();
    },
  };
}
