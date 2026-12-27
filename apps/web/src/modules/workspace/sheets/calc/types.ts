import type { FilterCell, FilterCondition } from '../model/filterTypes';

/** The style table's value, docs/sheets.md "Styles". Flags are only ever `true`. */
export interface SheetStyle {
  numFmt?: string; font?: string; size?: number;
  bold?: true; italic?: true; underline?: true; strike?: true; wrap?: true;
  color?: string; fill?: string; // '#RRGGBB'
  align?: 'left' | 'center' | 'right' | 'justify'; vAlign?: 'top' | 'middle' | 'bottom';
  border?: Partial<Record<'top' | 'right' | 'bottom' | 'left', { style: 'thin' | 'medium' | 'thick' | 'double' | 'dotted' | 'dashed'; color?: string }>>;
}

/** A string starting with '=' is a formula, with "'" literal text. The object is an array formula. */
export type StoredCell = number | boolean | string | { f: string; to: string };
export interface AxisProps { size?: number; hidden?: true; style?: string }
/** Plain data, so it can be posted to a worker. Keys of `cells`, `cellStyles` and `merges` are `rowId:colId`. */
export interface CalcSheet {
  name?: string; state: 'visible' | 'hidden'; frozenRows: number; frozenCols: number;
  rows: string[]; cols: string[]; deletedRows: string[]; deletedCols: string[];
  rowProps: [string, AxisProps][]; colProps: [string, AxisProps][];
  cells: [string, StoredCell][]; cellStyles: [string, string][]; merges: [string, string][];
}
export interface CalcBook {
  order: string[]; styles: [string, SheetStyle][]; names: [string, string][];
  locale?: string; timeZone?: string;
}
export type CalcChange =
  | { kind: 'cells'; sheet: string; set: [string, StoredCell | null][] }
  | { kind: 'cellStyles'; sheet: string; set: [string, string | null][] }
  /** Replaces the structure of a sheet, adds it when new. */
  | { kind: 'sheet'; sheet: string; value: Omit<CalcSheet, 'cells' | 'cellStyles'> }
  | { kind: 'book'; value: CalcBook };

/** The whole state of the document at one moment. */
export interface CalcState { book: CalcBook; sheets: [string, CalcSheet][] }

export type CalcValue = { value: number | boolean | string | { error: string }; text: string };

/** The engine as the worker sees it. Every call may throw; after a throw the instance is not used again. */
export interface CalcEngine {
  load(book: CalcBook, sheets: [string, CalcSheet][]): void;
  apply(changes: CalcChange[]): void;
  /** `careful` leaves out functions known to stop the engine. Values by sheet id, then `rowId:colId`. */
  calculate(careful: boolean): Map<string, Map<string, CalcValue>>;
}

/** What the text functions need to know: order, names and axes, never cells. */
export interface SheetStructure {
  book: CalcBook;
  sheets: [id: string, sheet: Omit<CalcSheet, 'cells' | 'cellStyles'>][];
}

/** The text of formulas, on the page. */
export interface SheetText {
  /** While it loads or after it failed, formulas cannot be edited, everything else can. */
  getSnapshot(): 'loading' | 'ready' | 'failed';
  subscribe(run: () => void): () => void;
  retry(): void;
  setStructure(structure: SheetStructure): void;
  /** Sheet id to the name it shows under, equal ones made unique, of the structure set last. */
  shownNames(): ReadonlyMap<string, string>;
  /** `=A1+1` typed in a sheet to the stored form with ids. An error is a formula that cannot be read. */
  toStable(text: string, sheet: string): { ok: string } | { error: 'syntax' | 'tooLong' };
  toA1(stored: string, sheet: string): string;
  /**
   * Called with the new structure while the old one is still set: the typed text, finished or not, with its references moved.
   * One reference alone comes back as exactly one, `#REF!` included: held structure changes are applied that way.
   */
  retarget(text: string, sheet: string, caret: number, next: SheetStructure): { text: string; caret: number };
  /** Whether each cell passes; null while there is no instance to ask. */
  filterCells(condition: FilterCondition, cells: readonly FilterCell[]): boolean[] | null;
}

export interface CalcSnapshot {
  status: 'loading' | 'calculating' | 'ready' | 'failed';
  /** The document version the values belong to. */
  version: number;
}

export interface CalcClient {
  /** The document is there, or was replaced: calculate what `snapshot()` gives. */
  load(): void;
  change(changes: CalcChange[]): void;
  valueOf(sheet: string, key: string): CalcValue | null;
  /** Changed since the last finished calculation, so the value shown is old. */
  isStale(sheet: string, key: string): boolean;
  getSnapshot(): CalcSnapshot;
  subscribe(run: (changed: { sheet: string; keys: string[] }[]) => void): () => void;
  retry(): void;
  destroy(): void;
}
