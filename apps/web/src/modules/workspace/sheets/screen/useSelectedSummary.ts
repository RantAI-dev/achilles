/** The sums of the selection, counted again only for a change that reaches them. */
import { useLayoutEffect, useMemo, useState } from 'react';
import type { Summary } from '../calc/summary';
import { contains } from '../grid/selection';
import type { Area } from '../grid/types';
import type { Controller } from './controller';
import { selectedSummary } from './selectedSummary';

/** A selection with more places than this is counted after the frame of a change, not within it. */
const AT_ONCE = 5_000;
/** Changes that follow each other this closely are counted together. */
const LATER_MS = 100;

export function useSelectedSummary(controller: Controller, area: Area): Summary | null {
  const { calc, model } = controller.workbook!;
  const { sheetId } = controller;
  const [reached, setReached] = useState(0);
  const rows = area.bottom - area.top + 1;
  const cols = area.right - area.left + 1;
  const several = rows > 1 || cols > 1;
  const large = rows * cols > AT_ONCE;

  useLayoutEffect(() => {
    if (!several) return;
    let timer: number | undefined;
    const count = () => {
      timer = undefined;
      setReached((n) => n + 1);
    };
    const again = () => {
      if (!large) count();
      else timer ??= window.setTimeout(count, LATER_MS);
    };
    const view = model.view(sheetId);
    const within = (key: string) => {
      const [rowId, colId] = key.split(':');
      const row = view.rowOf(rowId);
      const col = view.colOf(colId);
      return row !== null && col !== null && contains(area, row, col);
    };
    const offs = [
      model.subscribe((changes) => {
        // A style changes no number; anything else about the sheet may move or cover one.
        const reaches = changes.some(
          (change) =>
            (change.kind === 'sheet' && change.sheet === sheetId) ||
            (change.kind === 'cells' && change.sheet === sheetId && change.set.some(([key]) => within(key))),
        );
        if (reaches) again();
      }),
      calc.subscribe((changed) => {
        if (changed.some(({ sheet, keys }) => sheet === sheetId && keys.some(within))) again();
      }),
    ];
    return () => {
      for (const off of offs) off();
      window.clearTimeout(timer);
    };
  }, [model, calc, sheetId, area, several, large]);

  const { filters } = controller;
  const hidden = filters?.hiddenIds(sheetId);
  return useMemo(() => {
    if (!several) return null;
    const view = model.view(sheetId);
    return selectedSummary(model, calc, sheetId, area, (row) => !!filters?.hides(view, row));
  }, [model, calc, sheetId, area, reached, hidden]);
}
