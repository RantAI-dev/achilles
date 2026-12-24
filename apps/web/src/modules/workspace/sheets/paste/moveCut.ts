/** The paste of a cut: the cells move, so that formulas elsewhere follow them. */
import { planPaste } from '../clipboard/planPaste';
import type { ClipTable } from '../clipboard/types';
import { holdsHidden, SOME_HIDDEN } from '../filter/hiddenSelection';
import type { ActionReturn } from '../model/types';
import type { Controller } from '../screen/controller';
import { STILL_WRITING } from '../screen/refusalText';
import type { Cut } from './cutMark';
import { inTurn } from './inTurn';
import { idsOf } from './lines';
import { grow, show, type Into } from './pasteTable';
import { NO_ROOM } from './words';

/** `copy` pastes what was cut as a copy, when the cells changed before they could be moved. */
export function moveCut(c: Controller, table: ClipTable, cut: Cut, copy: (into: Into) => void): void {
  if (c.progress) return c.say(STILL_WRITING, 'cell');
  const view = c.view();
  const sheet = view.id;
  const selected = c.selection().area;
  const { top, left } = selected;
  // To the first cell of the selection, whatever its size: a move does not repeat.
  const plan = planPaste({ ...table, merges: [] }, { top, left, bottom: top, right: left }, { rows: view.rowCount, cols: view.colCount, merges: [] });
  if (!plan.ok) return c.say(NO_ROOM[plan.reason], 'cell');
  // The filter may have hidden rows of the cut cells since they were cut.
  const from = cut.intact();
  if (holdsHidden(c, view, selected) || holdsHidden(c, view, plan.area) || (from && holdsHidden(c, c.view(cut.sheet), from))) {
    return c.say(SOME_HIDDEN, 'cell');
  }
  const ids = idsOf(view, plan.area);
  const step = c.workbook!.model.oneStep();
  let outcome: 'moved' | Into | undefined;
  const move = function* (): Generator<ActionReturn> {
    yield* grow(step, view, plan, ids);
    const row = view.rowOf(ids.rows[0]);
    const col = view.colOf(ids.cols[0]);
    if (row === null || col === null) return;
    // Asked only now: others may have inserted or deleted lines, or written, while the rows were added.
    const source = cut.intact();
    if (!source) {
      const first = { row, col };
      outcome = { step, view, selection: { active: first, anchor: first, area: { top: row, left: col, bottom: row, right: col }, whole: null } };
      return;
    }
    outcome = 'moved';
    yield cut.move(() => step.moveCells(cut.sheet, source, sheet, row, col));
  };
  c.run(
    () => inTurn(move()),
    'cell',
    () => {
      if (outcome === 'moved') {
        cut.spend();
        show(c, sheet, ids);
      } else if (outcome) {
        cut.end();
        copy(outcome);
      }
    },
  );
}
