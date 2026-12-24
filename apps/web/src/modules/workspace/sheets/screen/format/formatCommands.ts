/** What the toolbar writes. Each action is one step to undo. */
import { visibleAreas, visibleSplitter } from '../../filter/hiddenSelection';
import type { ActionResult, ActionReturn, Area, BorderEdge, StyleChange } from '../../model/types';
import type { Controller } from '../controller';
import { borderWrites, type BorderChoice, type StyleWrite } from './borders';
import { decimalStart } from './numberChoices';
import { formatTarget } from './target';

export function applyStyle(c: Controller, change: StyleChange): void {
  const { view, area } = formatTarget(c);
  const areas = visibleAreas(c, view, area);
  c.run(() => c.workbook!.model.actions.setStyle(view.id, areas, change), 'cell');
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
  const areas = visibleAreas(c, view, area);
  c.run(() => c.workbook!.model.actions.clearFormat(view.id, areas), 'cell');
}

export function applyBorders(c: Controller, choice: BorderChoice, pen: BorderEdge): void {
  const { view, area } = formatTarget(c);
  const sheet = {
    rowCount: view.rowCount,
    colCount: view.colCount,
    merges: view.merges,
    rowHidden: (row: number) => view.rowHidden(row) || !!c.filters?.hides(view, row),
    colHidden: (col: number) => view.colHidden(col),
    border: (row: number, col: number) => view.styleAt(row, col)?.border,
  };
  const split = visibleSplitter(c, view);
  const writes = borderWrites(sheet, area, choice, pen).map(({ area, change }) => ({ areas: split(area), change }));
  c.run(() => asOne(c, view.id, writes.filter(({ areas }) => areas.length > 0)), 'cell');
}

/** Several writes as one step to undo. What was written before a refusal stays, and `run` offers to undo it. */
function asOne(c: Controller, sheet: string, writes: { areas: Area[]; change: StyleWrite['change'] }[]): ActionReturn {
  const step = c.workbook!.model.oneStep();
  const end = (all: ActionResult[]): ActionResult => all.find((result) => !('done' in result)) ?? { done: true };
  // All are asked for now, so that each takes its cells where they are now.
  const results: ActionReturn[] = [];
  for (const { areas, change } of writes) {
    const result = step.setStyle(sheet, areas, change);
    results.push(result);
    if (!(result instanceof Promise) && !('done' in result)) break;
  }
  const waits = results.some((result) => result instanceof Promise);
  return waits ? Promise.all(results).then(end) : end(results as ActionResult[]);
}
