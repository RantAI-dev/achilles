/** What the toolbar writes. Each action is one step to undo. */
import type { StyleChange } from '../../model/types';
import type { Controller } from '../controller';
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
