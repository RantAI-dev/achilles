/** Sizes rows or columns to their content, all of them as one step to undo. */
import type { GridAxisName } from '../grid/types';
import type { ActionResult, ActionReturn } from '../model/types';
import type { Controller } from './controller';
import { fitSize } from './fitSize';
import { STILL_WRITING } from './refusalText';

/** Neighbouring lines that get the same size, written at once. */
interface Run {
  from: number;
  to: number;
  size: number | null;
}

export function fitLines(c: Controller, within: HTMLElement, axis: GridAxisName, from: number, to: number): void {
  const { grid, workbook, sheetId } = c;
  if (!grid || !workbook) return;
  if (c.progress) return c.say(STILL_WRITING, 'cell');
  const source = workbook.source(sheetId);
  const view = workbook.model.view(sheetId);
  const used = view.usedArea();
  const [first, last] = !used ? [1, 0] : axis === 'row' ? [used.top, used.bottom] : [used.left, used.right];
  const runs: Run[] = [];
  // Measured before the first write, which changes what is in view.
  const end = Math.min(to, axis === 'row' ? view.rowCount : view.colCount);
  for (let line = Math.max(from, 1); line <= end; line += 1) {
    // Outside the used area there is nothing to measure: a row gets its own height back, a column stays.
    const size = line >= first && line <= last ? fitSize(source, grid, within, axis, line) : axis === 'row' ? null : undefined;
    if (size === undefined) continue;
    const run = runs.at(-1);
    if (run && run.to === line - 1 && run.size === size) run.to = line;
    else runs.push({ from: line, to: line, size });
  }
  if (runs.length === 0) return;
  c.run(() => {
    const step = workbook.model.oneStep();
    const resize = axis === 'row' ? step.resizeRows : step.resizeCols;
    return together(runs.map((run) => resize(sheetId, run.from, run.to, run.size)));
  }, 'cell');
}

/** The results of several actions as one: the first that was not done, if any. */
function together(results: ActionReturn[]): ActionReturn {
  const first = (all: ActionResult[]): ActionResult => all.find((result) => !('done' in result)) ?? { done: true };
  if (results.some((result) => result instanceof Promise)) return Promise.all(results).then(first);
  return first(results as ActionResult[]);
}
