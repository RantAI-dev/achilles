/** The paste of a cut: the cells move, so that formulas elsewhere follow them. */
import { planPaste } from '../clipboard/planPaste';
import type { ClipTable } from '../clipboard/types';
import type { ActionReturn, Area } from '../model/types';
import type { Controller } from '../screen/controller';
import { STILL_WRITING } from '../screen/refusalText';
import { inTurn } from './inTurn';
import { idsOf } from './lines';
import { grow, show } from './pasteTable';
import { NO_ROOM } from './words';

/** `moved` is called only once the cells are moved: a move that is refused leaves the cut as it is. */
export function moveCut(c: Controller, table: ClipTable, from: string, source: Area, moved: () => void): void {
  if (c.progress) return c.say(STILL_WRITING, 'cell');
  const view = c.view();
  const sheet = view.id;
  const { top, left } = c.selection().area;
  // To the first cell of the selection, whatever its size: a move does not repeat.
  const plan = planPaste({ ...table, merges: [] }, { top, left, bottom: top, right: left }, { rows: view.rowCount, cols: view.colCount, merges: [] });
  if (!plan.ok) return c.say(NO_ROOM[plan.reason], 'cell');
  const ids = idsOf(view, plan.area);
  const step = c.workbook!.model.oneStep();
  const move = function* (): Generator<ActionReturn> {
    yield* grow(step, view, plan, ids);
    const row = view.rowOf(ids.rows[0]);
    const col = view.colOf(ids.cols[0]);
    if (row !== null && col !== null) yield step.moveCells(from, source, sheet, row, col);
  };
  c.run(
    () => inTurn(move()),
    'cell',
    () => {
      moved();
      show(c, sheet, ids);
    },
  );
}
