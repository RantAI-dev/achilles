// The counts the server limits, as this page reads them: asked when an action starts, and again
// before each further transaction, because others write during the pauses.
import type { BookMirror } from './bookMirror';
import {
  MAX_AXIS_IDS,
  MAX_CELL_STYLES,
  MAX_CELLS,
  MAX_DELETED_IDS,
  MAX_MERGES,
  MAX_NAMES,
  MAX_ORDER,
  MAX_PROPS,
  MAX_SHEET_COLS,
  MAX_SHEET_ROWS,
  MAX_SHEETS,
  MAX_STYLES,
} from './limits';
import type { SheetMirror } from './sheetMirror';
import type { Refusal } from './types';

export type Counted =
  | 'cells'
  | 'cellStyles'
  | 'props'
  | 'axisIds'
  | 'deletedIds'
  | 'merges'
  | 'styles'
  | 'names'
  | 'sheets'
  | 'tabs'
  /** The ids of one axis of one sheet, deleted ones included. */
  | `${'rows' | 'cols'}/${string}`;

/** What a piece of work adds to the counts, less what it takes away. */
export type Adds = readonly (readonly [what: Counted, more: number])[];

interface Limit {
  max: number;
  reason: Refusal;
  held(book: BookMirror): number;
}

const sum = (book: BookMirror, of: (sheet: SheetMirror) => number): number => {
  let total = 0;
  for (const sheet of book.all.values()) total += of(sheet);
  return total;
};

const LIMITS: Record<Exclude<Counted, `${string}/${string}`>, Limit> = {
  cells: { max: MAX_CELLS, reason: 'cells', held: (book) => sum(book, (sheet) => sheet.cells.items) },
  cellStyles: { max: MAX_CELL_STYLES, reason: 'cellStyles', held: (book) => sum(book, (sheet) => sheet.cellStyles.items) },
  props: { max: MAX_PROPS, reason: 'props', held: (book) => sum(book, (sheet) => sheet.rowProps.items + sheet.colProps.items) },
  axisIds: { max: MAX_AXIS_IDS, reason: 'axisIds', held: (book) => sum(book, (sheet) => sheet.rows.items + sheet.cols.items) },
  deletedIds: {
    max: MAX_DELETED_IDS,
    reason: 'axisIds',
    held: (book) => sum(book, (sheet) => sheet.rows.deleted.items + sheet.cols.deleted.items),
  },
  merges: { max: MAX_MERGES, reason: 'merges', held: (book) => sum(book, (sheet) => sheet.raw.merges.size) },
  styles: { max: MAX_STYLES, reason: 'styles', held: (book) => book.raw.styles.size },
  names: { max: MAX_NAMES, reason: 'names', held: (book) => book.roots.names.size },
  sheets: { max: MAX_SHEETS, reason: 'sheets', held: (book) => book.all.size },
  tabs: { max: MAX_ORDER, reason: 'sheets', held: (book) => book.roots.order.length },
};

function limitOf(what: Counted): Limit {
  const slash = what.indexOf('/');
  if (slash < 0) return LIMITS[what as keyof typeof LIMITS];
  const axis = what.slice(0, slash) as 'rows' | 'cols';
  const sheet = what.slice(slash + 1);
  const held = (book: BookMirror) => book.all.get(sheet)?.[axis].items ?? 0;
  return axis === 'rows' ? { max: MAX_SHEET_ROWS, reason: 'rows', held } : { max: MAX_SHEET_COLS, reason: 'columns', held };
}

/** The refusal when there is no room for `more` of these. Adding none is never refused. */
export function full(book: BookMirror, what: Counted, more: number): Refusal | null {
  if (more <= 0) return null;
  const { max, reason, held } = limitOf(what);
  return held(book) + more > max ? reason : null;
}
