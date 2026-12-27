/**
 * The rows or columns of a header drag, by id: others may insert or delete lines before it ends, and
 * the numbers it began with would then name other lines.
 */
import type { GridAxisName } from '../grid/types';
import type { ActionReturn } from '../model/types';
import { inTurn } from '../paste/inTurn';
import { runs } from '../paste/lines';
import type { Controller } from './controller';

export interface HeldLines {
  sheet: string;
  axis: GridAxisName;
  ids: string[];
}

export function holdLines(c: Controller, axis: GridAxisName, from: number, to: number): HeldLines {
  const view = c.view();
  const idAt = (at: number) => (axis === 'row' ? view.rowAt(at) : view.colAt(at)) as string;
  return { sheet: view.id, axis, ids: Array.from({ length: to - from + 1 }, (_, i) => idAt(from + i)) };
}

/** Resizes them where they stand now, as one step to undo. Nothing happens when all of them are gone. */
export function resizeHeld(c: Controller, { sheet, axis, ids }: HeldLines, size: number): void {
  const { model } = c.workbook!;
  if (!model.raw.order.includes(sheet)) return;
  const view = c.view(sheet);
  const numberOf = (id: string) => (axis === 'row' ? view.rowOf(id) : view.colOf(id));
  const now = (left: string[]) => runs(left, 0, left.length - 1, numberOf);
  if (!now(ids).length) return;
  const step = model.oneStep();
  const resize = axis === 'row' ? step.resizeRows : step.resizeCols;
  const each = function* (): Generator<ActionReturn> {
    // Asked again after each: lines may have moved, and groups grown together, while the last ones were written.
    for (let left = ids, [run] = now(left); run; [run] = now(left)) {
      const [first, last] = run;
      left = left.filter((id) => {
        const at = numberOf(id);
        return at !== null && (at < first || at > last);
      });
      yield resize(sheet, first, last, size);
    }
  };
  c.run(() => inTurn(each()), 'cell');
}
