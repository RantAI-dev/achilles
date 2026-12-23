/** What the toolbar writes. Each action is one step to undo. */
import type { ActionResult, ActionReturn, BorderEdge, StyleChange } from '../../model/types';
import type { Controller } from '../controller';
import { borderWrites, type BorderChoice, type StyleWrite } from './borders';
import { decimalStart } from './numberChoices';
import { formatTarget } from './target';

export function applyStyle(c: Controller, change: StyleChange): void {
  const { view, area } = formatTarget(c);
  c.run(() => c.workbook!.model.actions.setStyle(view.id, area, change), 'cell');
}

/** One decimal more or fewer than the active cell has, for all that is selected. */
export function stepDecimals(c: Controller, step: (code: string) => string): void {
  const { view, anchor } = formatTarget(c);
  const shown = c.workbook!.source(view.id).cell(anchor.row, anchor.col);
  const start = decimalStart(view.styleAt(anchor.row, anchor.col)?.numFmt, shown);
  applyStyle(c, { numFmt: step(start) });
}

export function clearFormatting(c: Controller): void {
  const { view, area } = formatTarget(c);
  c.run(() => c.workbook!.model.actions.clearFormat(view.id, area), 'cell');
}

export function applyBorders(c: Controller, choice: BorderChoice, pen: BorderEdge): void {
  const { view, area } = formatTarget(c);
  const sheet = {
    rowCount: view.rowCount,
    colCount: view.colCount,
    merges: view.merges,
    rowHidden: (row: number) => view.rowHidden(row),
    colHidden: (col: number) => view.colHidden(col),
    border: (row: number, col: number) => view.styleAt(row, col)?.border,
  };
  c.run(() => asOne(c, view.id, borderWrites(sheet, area, choice, pen)), 'cell');
}

/** Several writes as one step to undo. When one is refused, what the others wrote is taken back. */
function asOne(c: Controller, sheet: string, writes: StyleWrite[]): ActionReturn {
  const { model } = c.workbook!;
  const step = model.oneStep();
  let written = false;
  const off = model.subscribe((changes, origin) => {
    if (origin === 'mine' && changes.some((change) => change.kind !== 'book')) written = true;
  });
  const end = (results: ActionResult[]): ActionReturn => {
    off();
    const failed = results.find((result) => !('done' in result));
    if (!failed) return { done: true };
    if (!written) return failed;
    const back = model.undo();
    return back instanceof Promise ? back.then(() => failed) : failed;
  };
  // All are asked for now, so that each takes its cells where they are now.
  const results: ActionReturn[] = [];
  for (const { area, change } of writes) {
    const result = step.setStyle(sheet, area, change);
    results.push(result);
    if (!(result instanceof Promise) && !('done' in result)) break;
  }
  const waits = results.some((result) => result instanceof Promise);
  return waits ? Promise.all(results).then(end) : end(results as ActionResult[]);
}
