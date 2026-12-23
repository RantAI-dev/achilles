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
