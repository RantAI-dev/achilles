/** What a format acts on, and what the toolbar shows. */
import { anchorOf, areaOf, growToMerges } from '../../grid/selection';
import type { Area, Pos } from '../../grid/types';
import type { SheetView } from '../../model/types';
import type { Controller } from '../controller';

export interface Target {
  view: SheetView;
  /** The active cell, or the first cell of its merge. */
  anchor: Pos;
  area: Area;
}

/** While a cell is edited it is that cell, also with the sheet of another in view; else the selection. */
export function formatTarget(c: Controller): Target {
  const { edit } = c.editing;
  const at = edit && c.editing.position();
  if (at) {
    const view = c.view(edit.sheet);
    const anchor = anchorOf(view.merges, at);
    return { view, anchor, area: growToMerges(areaOf(anchor, anchor), view.merges) };
  }
  const view = c.view();
  const { active, area } = c.selection();
  return { view, anchor: anchorOf(view.merges, active), area };
}
