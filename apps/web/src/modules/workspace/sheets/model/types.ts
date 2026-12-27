// The contract of the document model. Positions are 1-based live row and column numbers.
import type { StoredFilter } from './filterRule';
import type { FilterCondition, SheetFilter } from './filterTypes';

/** The style table's value, docs/sheets.md "Styles". Flags are only ever `true`. */
export interface SheetStyle {
  numFmt?: string;
  font?: string;
  size?: number;
  bold?: true;
  italic?: true;
  underline?: true;
  strike?: true;
  wrap?: true;
  /** `#RRGGBB` */
  color?: string;
  /** `#RRGGBB` */
  fill?: string;
  align?: 'left' | 'center' | 'right' | 'justify';
  vAlign?: 'top' | 'middle' | 'bottom';
  border?: Partial<Record<BorderSide, BorderEdge>>;
}

export type BorderSide = 'top' | 'right' | 'bottom' | 'left';

export interface BorderEdge {
  style: 'thin' | 'medium' | 'thick' | 'double' | 'dotted' | 'dashed';
  color?: string;
}

/** Both corners included. */
export interface Area {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

/** A cell content as stored, see "Cell content" in docs/sheets.md. */
export type StoredCell = number | boolean | string | { f: string; to: string };

export interface AxisProps {
  size?: number;
  hidden?: true;
  style?: string;
}

/** One sheet as stored, with rule R1 applied to its id lists and entry lists. */
export interface RawSheet {
  name?: string;
  state: 'visible' | 'hidden';
  color?: string;
  frozenRows: number;
  frozenCols: number;
  rows: readonly string[];
  cols: readonly string[];
  deletedRows: readonly string[];
  deletedCols: readonly string[];
  rowProps: ReadonlyMap<string, AxisProps>;
  colProps: ReadonlyMap<string, AxisProps>;
  cells: ReadonlyMap<string, StoredCell>;
  cellStyles: ReadonlyMap<string, string>;
  merges: ReadonlyMap<string, string>;
  /** Absent also for a stored value that is no filter. */
  filter?: StoredFilter;
}

export interface RawWorkbook {
  order: readonly string[];
  sheets: ReadonlyMap<string, RawSheet>;
  styles: ReadonlyMap<string, SheetStyle>;
  names: ReadonlyMap<string, string>;
  locale?: string;
  timeZone?: string;
}

/** What one transaction changed. `null` clears a key. */
export type RawChange =
  | { kind: 'cells'; sheet: string; set: [key: string, value: StoredCell | null][] }
  | { kind: 'cellStyles'; sheet: string; set: [key: string, style: string | null][] }
  /** Axis, props, merges, name or another field: read the sheet again from `raw`. */
  | { kind: 'sheet'; sheet: string }
  /** Order, styles, names or settings: read them again from `raw`. */
  | { kind: 'book' };

/** The live ids before an id of the axis list, and up to and including it. Live iff they differ. */
export interface Reach {
  before: number;
  through: number;
}

export interface SheetView {
  readonly id: string;
  readonly rowCount: number;
  readonly colCount: number;
  rowAt(row: number): string | undefined;
  colAt(col: number): string | undefined;
  /** The number of a live row, else null. */
  rowOf(id: string): number | null;
  colOf(id: string): number | null;
  /** Also for a deleted id; null when the axis list does not hold it. */
  rowReach(id: string): Reach | null;
  colReach(id: string): Reach | null;
  cellAt(row: number, col: number): StoredCell | undefined;
  styleAt(row: number, col: number): SheetStyle | undefined;
  rowSize(row: number): number | undefined;
  colSize(col: number): number | undefined;
  rowHidden(row: number): boolean;
  colHidden(col: number): boolean;
  /** By rule R6, in the order of first row, then first column. */
  readonly merges: readonly Area[];
  /** The smallest area with every cell that has a content or an own style, and every merge. */
  usedArea(): Area | null;
  /** By rule R10; the same object while nothing about it changed. */
  filter(): SheetFilter | null;
}

/** Gives the view of a sheet of the workbook, or undefined. */
export interface SheetViews {
  find(sheetId: string): SheetView | undefined;
}

export interface SheetTab {
  id: string;
  name: string;
  color?: string;
  state: 'visible' | 'hidden';
}

export interface CellPosition {
  sheet: string;
  row: number;
  col: number;
}

/** The limit, rule or check that stopped an action. Nothing was changed. */
export type Refusal =
  | 'cells'
  | 'cellStyles'
  | 'props'
  | 'styles'
  | 'rows'
  | 'columns'
  | 'axisIds'
  | 'sheets'
  | 'merges'
  | 'names'
  | 'textLength'
  | 'formulaLength'
  | 'formula'
  | 'value'
  | 'sheetName'
  | 'area'
  | 'sheet'
  | 'lastVisibleSheet'
  | 'arrayFormula'
  /** The action would take, or write over, only a part of a merge. */
  | 'mergeCut'
  /** A sort has a merged cell in its area. */
  | 'merged'
  /** The condition breaks a rule or a limit of a filter, or its column has no filter. */
  | 'filter';

export type ActionResult =
  | { done: true; sheet?: string }
  | { refused: Refusal }
  /** The page may not edit: nothing was done. */
  | { readOnly: true }
  /**
   * The rest of the action was not written: the document went away, the page may no longer edit,
   * or `reason` came up while it ran.
   */
  | { dropped: true; reason?: Refusal };

/**
 * Small actions are done when the call returns. Very large ones, and those behind them, promise. A
 * call that may not edit, or whose arguments are refused, is answered at once, also behind another
 * action. A refusal found only when its turn comes is what the promise gives.
 */
export type ActionReturn = ActionResult | Promise<ActionResult>;

/** A part of a style to set; `null` or `false` removes it. */
export type StyleChange = {
  [K in Exclude<keyof SheetStyle, 'border'>]?: SheetStyle[K] | null | false;
} & { border?: Partial<Record<BorderSide, BorderEdge | null>> | null };

export interface SheetActions {
  setCells(sheet: string, cells: readonly (readonly [row: number, col: number, value: StoredCell | null])[]): ActionReturn;
  setStyle(sheet: string, area: Area | readonly Area[], change: StyleChange): ActionReturn;
  clearFormat(sheet: string, area: Area | readonly Area[]): ActionReturn;
  insertRows(sheet: string, before: number, count: number): ActionReturn;
  insertCols(sheet: string, before: number, count: number): ActionReturn;
  deleteRows(sheet: string, from: number, to: number): ActionReturn;
  /** Rows of several areas at once, one step to undo. */
  deleteRowAreas(sheet: string, areas: readonly Area[]): ActionReturn;
  /** A new filter without conditions, or none. `open`: rows added below the last one belong to it. */
  setFilter(sheet: string, area: Area | null, open?: boolean): ActionReturn;
  /** Changes the condition of one column of the filter there is when its turn comes. */
  setFilterColumn(sheet: string, col: number, condition: FilterCondition | null): ActionReturn;
  deleteCols(sheet: string, from: number, to: number): ActionReturn;
  resizeRows(sheet: string, from: number, to: number, size: number | null): ActionReturn;
  resizeCols(sheet: string, from: number, to: number, size: number | null): ActionReturn;
  hideRows(sheet: string, from: number, to: number): ActionReturn;
  hideCols(sheet: string, from: number, to: number): ActionReturn;
  showRows(sheet: string, from: number, to: number): ActionReturn;
  showCols(sheet: string, from: number, to: number): ActionReturn;
  merge(sheet: string, area: Area): ActionReturn;
  unmerge(sheet: string, area: Area): ActionReturn;
  freeze(sheet: string, rows: number, cols: number): ActionReturn;
  addSheet(name: string): ActionReturn;
  duplicateSheet(id: string, name: string): ActionReturn;
  renameSheet(id: string, name: string): ActionReturn;
  deleteSheet(id: string): ActionReturn;
  /** `to` is the 0-based place in `raw.order` after the move. */
  moveSheet(id: string, to: number): ActionReturn;
  colorSheet(id: string, color: string | null): ActionReturn;
  setSheetState(id: string, state: 'visible' | 'hidden'): ActionReturn;
  moveCells(sheet: string, area: Area, toSheet: string, row: number, col: number): ActionReturn;
  /**
   * Each row of the area gets what another row of it had: row `i`, counted from 0, gets row
   * `order[i]`, contents and shown styles, inside the columns of the area. A formula is written as a
   * copy to its new row would be; references to the area stay where they are. Sizes and hidden rows
   * stay. A merge in the area, or an array formula over more than one row of it, refuses the sort.
   *
   * It is one step to undo, and a large one is written in parts. After every part the rows of the
   * area hold the rows there were, in some order: a sort that stops half-way loses and doubles
   * nothing. Only a row too wide for one part may be cut through, with one other row.
   *
   * It goes by the ids of the rows and columns: what another person inserts meanwhile stays where it
   * is, a row they delete takes what it shows, and an edit of theirs goes with the row shown where
   * they made it. Undo puts back what the sort wrote over, their edits at those places among it.
   */
  sortRows(sheet: string, area: Area, order: readonly number[]): ActionReturn;
}

export interface SheetModelOptions {
  editable(): boolean;
  /** Waits between the transactions of a very large action so the page can draw. */
  pause?(): Promise<void>;
  onProgress?(done: number, total: number): void;
}

export interface SheetModel {
  readonly raw: RawWorkbook;
  /** The visible tabs in order, with their stored names. */
  sheets(): SheetTab[];
  view(sheetId: string): SheetView;
  subscribe(run: (changes: RawChange[], origin: 'mine' | 'other') => void): () => void;
  readonly actions: SheetActions;
  /**
   * Actions called through the returned object are one step to undo and redo, also those that are
   * split or wait their turn. A refusal is per action: what was written before it stays and is one
   * step. When another action comes in between, the object's actions are two steps around it.
   */
  oneStep(): SheetActions;
  undo(): ActionReturn;
  redo(): ActionReturn;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  destroy(): void;
}
