/** The style table's value, docs/sheets.md "Styles". Flags are only ever `true`. */
export interface SheetStyle {
  numFmt?: string; font?: string; size?: number;
  bold?: true; italic?: true; underline?: true; strike?: true; wrap?: true;
  color?: string; fill?: string; // '#RRGGBB'
  align?: 'left' | 'center' | 'right' | 'justify'; vAlign?: 'top' | 'middle' | 'bottom';
  border?: Partial<Record<'top' | 'right' | 'bottom' | 'left', { style: 'thin' | 'medium' | 'thick' | 'double' | 'dotted' | 'dashed'; color?: string }>>;
}
/** Both corners included. */
export interface Area { top: number; left: number; bottom: number; right: number }

/** docs/sheets.md "Cell content". */
export type StoredCell = number | boolean | string | { f: string; to: string };

/**
 * A clipboard can be written by anyone. Its formulas are checked for their `=` and length only, not for
 * the rest the server refuses (nesting, brackets, control characters, tokens). Whoever pastes checks
 * each cell with the model before writing; for a refused formula it writes `value` and names `formulas`
 * as dropped, so that one cell does not cost the whole paste.
 */
export interface ClipCell {
  /** What the document holds; in formulas references are tokens with ids. */
  stored?: StoredCell;
  /** The formula as a person sees it (`=A1*2`), when `stored` is one. */
  formula?: string;
  /** A formula from outside with references relative to its own cell; `formulaAt` places it. */
  r1c1?: string;
  /** The value behind the shown text: result of a formula, else the content. */
  value?: number | boolean | string;
  text: string;
  style?: SheetStyle;
}

export interface ClipSource { document: string; sheet: string; area: Area; cut: boolean; copyId: string }

/** What of a clipboard could not be taken over. */
export type Dropped = 'size' | 'rows' | 'columns' | 'cells' | 'text' | 'merges' | 'images' | 'formulas';

export interface ClipTable {
  rows: number; cols: number;
  /** Only cells with something in them, key `row:col`, 1-based inside the table. */
  cells: ReadonlyMap<string, ClipCell>;
  /** They lie inside the table and do not overlap. */
  merges: readonly Area[];
  colSizes?: readonly (number | undefined)[];
  /** Only for our own format. */
  source?: ClipSource;
  dropped?: readonly Dropped[];
}
