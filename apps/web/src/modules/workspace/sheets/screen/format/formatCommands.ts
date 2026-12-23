/** What the toolbar writes. Each action is one step to undo. */
import type { StyleChange } from '../../model/types';
import type { Controller } from '../controller';
import { formatTarget } from './target';

export function applyStyle(c: Controller, change: StyleChange): void {
  const { view, area } = formatTarget(c);
  c.run(() => c.workbook!.model.actions.setStyle(view.id, area, change), 'cell');
}
