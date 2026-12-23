/**
 * The cells of a cut, marked until they are pasted. The paste moves them only while they are still
 * the ones that were cut.
 */
import { canonical } from '../model/styles';
import type { ActionResult, ActionReturn, Area, RawChange, SheetView } from '../model/types';
import type { Controller } from '../screen/controller';
import type { AreaIds } from './lines';

export interface Cut {
  readonly sheet: string;
  /** False once the mark ended, whatever ended it. */
  readonly marked: boolean;
  /** True once the cells were moved. */
  readonly spent: boolean;
  /** True once a move of the cells stopped after it had written some of them: the cut is over. */
  readonly halted: boolean;
  /** Runs the write that moves the cells. What it writes itself is no change to the cut. */
  move(write: () => ActionReturn): ActionReturn;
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

/** The merges that reach into the area, told apart by their place in it. */
function mergesIn(c: Controller, sheet: string, { top, left, bottom, right }: Area): unknown[] {
  const view = c.view(sheet);
  const merges: unknown[] = view.merges
    .filter((m) => m.top <= bottom && m.bottom >= top && m.left <= right && m.right >= left)
    .map((m) => [m.top - top, m.left - left, m.bottom - top, m.right - left]);
  // Also the stored merges that another one puts out of force.
  for (const [first, last] of c.workbook!.model.raw.sheets.get(sheet)!.merges) {
    const [rowId, colId] = first.split(':');
    const row = view.rowOf(rowId);
    const col = view.colOf(colId);
    if (row !== null && col !== null && row >= top && row <= bottom && col >= left && col <= right) merges.push([row - top, col - left, last]);
  }
  return merges.sort();
}

/**
 * All that a move takes along: contents, styles and merges, told apart by their place in the area.
 * The stored entries, as the move reads them: a merge hides what a cell under it still holds.
 */
function printOf(c: Controller, sheet: string, area: Area): string {
  const view = c.view(sheet);
  const raw = c.workbook!.model.raw.sheets.get(sheet)!;
  const cells: unknown[] = [];
  for (let row = area.top; row <= area.bottom; row += 1) {
    for (let col = area.left; col <= area.right; col += 1) {
      const style = view.styleAt(row, col);
      cells.push([raw.cells.get(`${view.rowAt(row)}:${view.colAt(col)}`) ?? null, style ? canonical(style) : null]);
    }
  }
  return JSON.stringify([cells, mergesIn(c, sheet, area)]);
}

/** What can change without a change of any cell entry: merges and the styles of whole lines. */
function frameOf(c: Controller, sheet: string, area: Area, { rows, cols }: AreaIds): string {
  const raw = c.workbook!.model.raw.sheets.get(sheet)!;
  return JSON.stringify([
    rows.map((id) => raw.rowProps.get(id)?.style),
    cols.map((id) => raw.colProps.get(id)?.style),
    mergesIn(c, sheet, area),
  ]);
}

export function holdCut(c: Controller, sheet: string, ids: AreaIds): Cut {
  const { model } = c.workbook!;
  const area = () => (c.workbook?.model.raw.order.includes(sheet) ? areaOf(c.view(sheet), ids) : null);
  const first = area();
  const print = first && printOf(c, sheet, first);
  const frame = first && frameOf(c, sheet, first, ids);
  const intact = () => {
    const now = area();
    return now && printOf(c, sheet, now) === print ? now : null;
  };
  let marked = true;
  let spent = false;
  let moving = false;
  let halted = false;
  const offs: (() => void)[] = [];
  const end = () => {
    if (!marked) return;
    marked = false;
    // Before the emit, which would call back here.
    for (const off of offs.splice(0)) off();
    c.emit();
  };
  const rows = new Set(ids.rows);
  const cols = new Set(ids.cols);
  const held = (key: string) => {
    const [row, col] = key.split(':');
    return rows.has(row) && cols.has(col);
  };
  /** Ends the mark when changes made here leave something other than what was cut. */
  const follow = (changes: RawChange[]) => {
    const here = changes.filter((change) => change.kind === 'book' || change.sheet === sheet);
    if (here.some((change) => 'set' in change && change.set.some(([key]) => held(key)))) {
      if (!intact()) end();
      return;
    }
    // No entry of the source changed, so its cells are not read again for what was written elsewhere.
    if (!here.some((change) => !('set' in change))) return;
    const now = area();
    if (!now || frameOf(c, sheet, now, ids) !== frame) end();
  };
  const move = (write: () => ActionReturn): ActionReturn => {
    let wrote = false;
    moving = true;
    // Its own subscription: the mark may end while the move runs, and then nothing else listens.
    const off = model.subscribe((_, origin) => void (wrote ||= origin === 'mine'));
    const settle = (result: ActionResult) => {
      off();
      moving = false;
      if (!('done' in result) && wrote) {
        halted = true;
        end();
      }
      return result;
    };
    const result = write();
    if (!(result instanceof Promise)) return settle(result);
    return result.then(settle, (error: unknown) => {
      settle({ dropped: true });
      throw error;
    });
  };
  offs.push(
    model.subscribe((changes, origin) => {
      if (origin === 'mine' && !moving) follow(changes);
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
    get halted() {
      return halted;
    },
    move,
    intact,
    outline: () => (marked && c.sheetId === sheet ? area() : null),
    end,
    spend() {
      spent = true;
      end();
    },
  };
}
