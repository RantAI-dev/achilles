/** A sheet of names and cities under a header, and what the grid shows of it. */
import type { FilterCondition } from '../../../model/filterTypes';
import type { Area, SheetModel } from '../../../model/types';
import { room, type Mounted, type Room } from '../../../screen/__tests__/support/mount';
import type { StandInText } from '../../../screen/__tests__/support/standInText';

export const ROWS = [
  ['Name', 'City', 'Sales'],
  ['Ana', 'Jakarta', 5],
  ['Budi', 'Bandung', 12],
  ['Citra', 'Jakarta', 7],
  ['Dewi', 'Surabaya', 20],
  ['Eka', 'Bandung', 1],
] as const;

/** Header in row 1 and five people below it, in A1:C6. */
export function people(more?: (model: SheetModel, sheet: string) => void, text?: StandInText): Room {
  return room((model) => {
    const sheet = model.raw.order[0];
    model.actions.setCells(
      sheet,
      ROWS.flatMap((row, r) => row.map((value, c) => [r + 1, c + 1, value] as const)),
    );
    more?.(model, sheet);
  }, text);
}

export const AREA = { top: 1, left: 1, bottom: 6, right: 3 };

/** Writes a filter and the conditions of its columns. */
export const filtering =
  (conditions: readonly (readonly [col: number, condition: FilterCondition])[] = [], area: Area = AREA, open = false) =>
  (model: SheetModel, sheet: string): void => {
    model.actions.setFilter(sheet, area, open);
    for (const [col, condition] of conditions) model.actions.setFilterColumn(sheet, col, condition);
  };

/** The numbers of the rows in view, without the header row of the grid. */
export const rowsShown = (view: Mounted, upTo = 8): number[] =>
  [...view.container.querySelectorAll('[role="grid"] [role="rowheader"]')].map((cell) => Number(cell.textContent)).filter((row) => row <= upTo);
