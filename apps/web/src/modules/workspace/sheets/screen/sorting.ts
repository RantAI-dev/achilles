/**
 * Sorting from the screen: reads the calculated values of the key columns, waits for the
 * calculation where they depend on it, and hands the order to the model.
 */
import { isPlain, provisionalValue } from '../calc/provisional';
import type { Area } from '../grid/types';
import type { SheetView } from '../model/types';
import type { Controller } from './controller';
import { REFUSAL_TEXT, STILL_WRITING } from './refusalText';
import { leaving, sortOrder, type SortColumn, type SortValue } from './sortOrder';

export const SORT_WAITS = 'Sorting once the formulas are calculated';
export const SORT_FAILED = 'The formulas could not be calculated, so nothing was sorted';
export const SORT_EDITING = 'Nothing was sorted: a cell was being edited';
export const SORT_LEFT = 'Nothing was sorted: another sheet was opened';
export const NOTHING_TO_SORT = 'There is nothing to sort';
/** A calculation shorter than this is not worth a word. */
const MOMENT_MS = 500;

export interface SortKey {
  col: number;
  descending: boolean;
}

/** One sort of each screen waits at most. */
const waiting = new WeakMap<Controller, () => void>();

/** Sorts the sheet's used rows below the frozen ones by the column of the active cell. */
export function sortSheet(c: Controller, descending: boolean): void {
  const view = c.view();
  const used = view.usedArea();
  if (!used) return;
  const top = c.workbook!.model.raw.sheets.get(view.id)!.frozenRows + 1;
  sortRows(c, { top, left: 1, bottom: used.bottom, right: view.colCount }, [{ col: c.selection().active.col, descending }]);
}

/** The values of each key column, or why they cannot be read yet. */
function valuesOf(c: Controller, view: SheetView, rows: Area, keys: readonly SortKey[]): SortColumn[] | 'wait' | 'failed' {
  const { calc, model } = c.workbook!;
  const { status } = calc.getSnapshot();
  const locale = model.raw.locale;
  let calculated = false;
  let old = false;
  // An array formula writes into cells that hold nothing of their own, to the right of its cell.
  for (const [key, stored] of model.raw.sheets.get(view.id)!.cells) {
    if (typeof stored !== 'object') continue;
    const [rowId, colId] = key.split(':');
    const row = view.rowOf(rowId);
    const from = view.colOf(colId);
    if (row === null || row < rows.top || row > rows.bottom || from === null) continue;
    const to = view.colReach(stored.to.slice(stored.to.indexOf(':') + 1))?.through ?? from;
    calculated ||= keys.some(({ col }) => col >= from && col <= to);
  }
  const columns = keys.map(({ col, descending }): SortColumn => {
    const values: SortValue[] = [];
    for (let row = rows.top; row <= rows.bottom; row += 1) {
      const stored = view.cellAt(row, col);
      if (stored !== undefined && isPlain(stored)) {
        values.push(provisionalValue(stored, locale).value);
        continue;
      }
      const key = `${view.rowAt(row)}:${view.colAt(col)}`;
      const value = calc.valueOf(view.id, key)?.value ?? null;
      if (stored !== undefined || value !== null) {
        calculated = true;
        old ||= calc.isStale(view.id, key);
      }
      values.push(value);
    }
    return { values, descending };
  });
  if (!calculated) return columns;
  if (status === 'failed') return 'failed';
  // A formula may be old without being marked: what it reads has changed.
  return status === 'ready' && !old ? columns : 'wait';
}

/**
 * Sorts the rows of an area by the keys, the first one first. It goes by the ids of the rows and
 * columns, so rows that others insert or delete while it waits are taken in or left out.
 */
export function sortRows(c: Controller, area: Area, keys: readonly SortKey[]): void {
  waiting.get(c)?.();
  if (c.progress) return c.say(STILL_WRITING, 'cell');
  const workbook = c.workbook!;
  const view = c.view();
  const sheet = view.id;
  if (keys.length === 0) return;
  if (area.bottom <= area.top) return c.say(NOTHING_TO_SORT, 'cell');
  const ids = {
    top: view.rowAt(area.top)!,
    bottom: view.rowAt(area.bottom)!,
    left: view.colAt(area.left)!,
    right: view.colAt(area.right)!,
    keys: keys.map(({ col, descending }) => ({ col: view.colAt(col)!, descending })),
  };

  /** What to do now, or null while the values are being calculated. */
  const next = (): (() => void) | null => {
    const top = (view.rowReach(ids.top)?.before ?? view.rowCount) + 1;
    const bottom = view.rowReach(ids.bottom)?.through ?? 0;
    const left = (view.colReach(ids.left)?.before ?? view.colCount) + 1;
    const right = view.colReach(ids.right)?.through ?? 0;
    const present = ids.keys.flatMap(({ col, descending }) => {
      const at = view.colOf(col);
      return at === null ? [] : [{ col: at, descending }];
    });
    if (bottom < top || right < left || present.length === 0) return () => c.say(REFUSAL_TEXT.area, 'cell');
    const rows = { top, left, bottom, right };
    const columns = valuesOf(c, view, rows, present);
    if (columns === 'wait') return null;
    if (columns === 'failed') return () => c.say(SORT_FAILED, 'cell');
    // A row that nobody sees neither comes into view nor takes the place of one that people see.
    const order = leaving(sortOrder(columns, workbook.model.raw.locale), (at) => view.rowHidden(top + at));
    return () => c.run(() => workbook.model.actions.sortRows(sheet, rows, order), 'cell');
  };

  const now = next();
  if (now) return now();
  const offs: (() => void)[] = [];
  const stop = () => {
    for (const off of offs.splice(0)) off();
    waiting.delete(c);
    if (c.callout?.text === SORT_WAITS) {
      c.callout = null;
      c.emit();
    }
  };
  const again = () => {
    // A stop takes effect at once, also for the listeners still to be told.
    if (offs.length === 0) return;
    // A lost right and a reload have the screen's own words.
    if (c.workbook !== workbook || c.readOnly) return stop();
    if (c.sheetId !== sheet) {
      stop();
      // Deleted or hidden by another, the person opened nothing.
      return c.say(c.tabs.some((tab) => tab.id === sheet) ? SORT_LEFT : REFUSAL_TEXT.sheet, 'cell');
    }
    if (c.editing.edit) {
      stop();
      return c.say(SORT_EDITING, 'cell');
    }
    const act = next();
    if (!act) return;
    stop();
    act();
  };
  const timer = window.setTimeout(() => c.say(SORT_WAITS, 'cell'), MOMENT_MS);
  offs.push(() => window.clearTimeout(timer), workbook.calc.subscribe(again), c.signal.subscribe(again));
  waiting.set(c, stop);
}
