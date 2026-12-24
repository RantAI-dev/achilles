/** What a selection is where the filter hides some of its rows: the rows in view, or a refusal. */
import type { Area, SheetView } from '../model/types';
import type { Controller } from '../screen/controller';

export const SOME_HIDDEN = 'Some rows are hidden by the filter. Clear the filter first.';

/** Cuts areas down to the rows the filter leaves in, as runs of rows that follow each other. */
export function visibleSplitter(c: Controller, view: SheetView): (area: Area) => Area[] {
  const hidden = c.filters?.hiddenRows(view) ?? [];
  return (area) => {
    const parts: Area[] = [];
    let top = area.top;
    for (const row of hidden) {
      if (row < top || row > area.bottom) continue;
      if (row > top) parts.push({ ...area, top, bottom: row - 1 });
      top = row + 1;
    }
    if (top <= area.bottom) parts.push({ ...area, top });
    return parts;
  };
}

export const visibleAreas = (c: Controller, view: SheetView, area: Area): Area[] => visibleSplitter(c, view)(area);

export const holdsHidden = (c: Controller, view: SheetView, { top, bottom }: Area): boolean =>
  c.filters?.hiddenRows(view).some((row) => row >= top && row <= bottom) ?? false;

/** The first row a sort that was asked from `top` on takes: the header row of the filter stays where it is. */
export function belowHeader(view: SheetView, top: number): number {
  return view.filter()?.area.top === top ? top + 1 : top;
}
