// The counts the server limits, as this page reads them: asked when an action starts, and again
// before each further transaction, because others write during the pauses.
import type { BookMirror } from './bookMirror';
import { MAX_CELL_STYLES, MAX_CELLS, MAX_PROPS } from './limits';
import type { SheetMirror } from './sheetMirror';
import type { Refusal } from './types';

export type Counted = 'cells' | 'cellStyles' | 'props';

const LIMITS: Record<Counted, { max: number; held(sheet: SheetMirror): number }> = {
  cells: { max: MAX_CELLS, held: (sheet) => sheet.cells.items },
  cellStyles: { max: MAX_CELL_STYLES, held: (sheet) => sheet.cellStyles.items },
  props: { max: MAX_PROPS, held: (sheet) => sheet.rowProps.items + sheet.colProps.items },
};

/** The refusal when the workbook has no room for `more` of these. Adding none is never refused. */
export function full(book: BookMirror, what: Counted, more: number): Refusal | null {
  if (more <= 0) return null;
  const { max, held } = LIMITS[what];
  let total = more;
  for (const sheet of book.all.values()) total += held(sheet);
  return total > max ? what : null;
}
