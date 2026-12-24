/**
 * The grid's contract. The grid holds no document and does no calculation: it reads a `GridSource`
 * and reports input through callbacks. All `row` and `col` numbers are 1-based, as in A1 notation.
 */
import type { Ref } from 'react';

export interface BorderLine {
  style: 'thin' | 'medium' | 'thick' | 'double' | 'dotted' | 'dashed';
  color?: string;
}

/** The style table's value. Flags are only ever `true`. */
export interface SheetStyle {
  numFmt?: string;
  font?: string;
  size?: number;
  bold?: true;
  italic?: true;
  underline?: true;
  strike?: true;
  wrap?: true;
  /** '#RRGGBB' */
  color?: string;
  fill?: string;
  align?: 'left' | 'center' | 'right' | 'justify';
  vAlign?: 'top' | 'middle' | 'bottom';
  border?: Partial<Record<'top' | 'right' | 'bottom' | 'left', BorderLine>>;
}

/** Both corners included. */
export interface Area {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface GridCell {
  text: string;
  kind: 'number' | 'text' | 'bool' | 'error';
  style: SheetStyle | null;
  /** The value is being calculated again. */
  pending?: boolean;
}

export interface GridSource {
  readonly rowCount: number;
  readonly colCount: number;
  readonly frozenRows: number;
  readonly frozenCols: number;
  /** CSS pixels, 0 when hidden. */
  rowSize(row: number): number;
  colSize(col: number): number;
  /** Null when there is nothing to draw, not even a style. */
  cell(row: number, col: number): GridCell | null;
  /** A change gives a new array and never alters this one: the index of the merges is kept by array. */
  readonly merges: readonly Area[];
  /** 'layout': counts, sizes, frozen parts or merges changed. 'cells': only contents. */
  subscribe(run: (change: 'cells' | 'layout') => void): () => void;
  /**
   * The last row and column that hold content, for Ctrl+End. A source without it makes the grid
   * search a small sheet itself and go to the sheet's last cell on a large one.
   */
  lastUsed?(): Pos;
}

export interface Pos {
  row: number;
  col: number;
}

/**
 * `active` lies in `area`; `anchor` is the fixed corner of a growing selection. `whole`: whole rows
 * or columns were selected.
 */
export interface GridSelection {
  active: Pos;
  anchor: Pos;
  area: Area;
  whole: 'rows' | 'cols' | 'all' | null;
}

export interface GridPeer {
  id: string;
  name: string;
  /** Index into the peer tones. */
  tone: number;
  active: Pos;
  area: Area;
}

/** The text being edited. The parent owns it, because the formula bar edits the same text. */
export interface GridEdit {
  at: Pos;
  text: string;
  from: 'cell' | 'bar';
}

export type AfterCommit = 'stay' | 'down' | 'up' | 'right' | 'left';

export type GridAxisName = 'row' | 'col';
export type GridShortcut = 'bold' | 'italic' | 'underline';

export interface GridMenu {
  /** Viewport (client) coordinates. */
  x: number;
  y: number;
  target: 'cells' | 'row' | 'col' | 'corner';
}

export type FillDirection = 'down' | 'up' | 'right' | 'left';

/** What the fill handle and its keys ask for. The area is the selection the handle was taken on. */
export interface GridFill {
  /** The handle was taken. Lines may move before `drag` names a row or column. */
  start(area: Area): void;
  /** Released beyond the source: fill up to row or column `to`. `counting`: Ctrl, on a Mac Cmd. */
  drag(direction: FillDirection, to: number, counting: boolean): void;
  /** A double click on the handle. */
  down(): void;
  /** Ctrl+D and Ctrl+R. */
  key(direction: 'down' | 'right'): void;
  /** What a fill did, said while the area stays selected. */
  report?: { text: string; area: Area } | null;
}

/** The buttons of the header cells of a filter. */
export interface GridFilter {
  /** The header row, and the first and last column that have a button. */
  row: number;
  left: number;
  right: number;
  /** The columns with a condition. */
  active: ReadonlySet<number>;
  /** A button was asked for, after its cell was selected. `button` is its box in client coordinates. */
  open(col: number, button: DOMRect): void;
}

/** The part of a 2D context the grid draws with, so a test can record it. */
export type PaintContext = Pick<
  CanvasRenderingContext2D,
  | 'save' | 'restore' | 'beginPath' | 'rect' | 'clip' | 'fillRect' | 'strokeRect' | 'clearRect'
  | 'fillText' | 'setTransform' | 'moveTo' | 'lineTo' | 'stroke' | 'setLineDash' | 'font'
  | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'globalAlpha' | 'textBaseline' | 'textAlign' | 'fill' | 'closePath'
> & { measureText(text: string): { width: number } };

/** Replaces what a DOM without a canvas or a layout cannot answer. The app leaves it out. */
export interface GridSurface {
  context?(canvas: HTMLCanvasElement): PaintContext | null;
  size?(element: HTMLElement): { width: number; height: number };
}

export interface SheetGridHandle {
  focus(): void;
  reveal(pos: Pos): void;
  /** Before rows leave or come back: the row at the top of the window stays there, or the next one that shows. */
  keepTopRow(): void;
  /** The area on screen in client coordinates, or null when none of it is in view. */
  rectOf(area: Area): DOMRect | null;
}

export interface SheetGridProps {
  source: GridSource;
  /** Accessible name. */
  label: string;
  readOnly: boolean;
  selection: GridSelection;
  onSelect(selection: GridSelection): void;
  /**
   * Null as soon as its cell is gone. While an input method composes, `at` may follow the cell when
   * lines move, but never go to another cell: the composition would be written there.
   */
  edit: GridEdit | null;
  /** `text` null: edit the present content (F2, double click). A string replaces it. */
  onEditStart(at: Pos, text: string | null): void;
  onEditText(text: string): void;
  /**
   * Write the edit. The grid then moves the selection itself through `onSelect`, because it knows
   * about merges, hidden rows and the column a run of Tabs began in; `after` only says which way.
   */
  onEditCommit(after: AfterCommit): void;
  onEditCancel(): void;
  /** A click now inserts a reference into the formula. */
  pointing: boolean;
  onPoint(area: Area, done: boolean): void;
  peers: readonly GridPeer[];
  onClear(area: Area): void;
  /** A header edge was taken. Lines may move before `onResize` names the same numbers. */
  onResizeStart?(axis: GridAxisName, from: number, to: number): void;
  onResize(axis: GridAxisName, from: number, to: number, size: number): void;
  onAutoSize(axis: GridAxisName, from: number, to: number): void;
  onMenu(menu: GridMenu): void;
  onCopy(event: ClipboardEvent): void;
  onCut(event: ClipboardEvent): void;
  onPaste(event: ClipboardEvent): void;
  onUndo(): void;
  onRedo(): void;
  onShortcut(name: GridShortcut): void;
  /** Without it there is no fill handle. */
  fill?: GridFill;
  /** Without it no cell has a filter button. */
  filter?: GridFilter;
  surface?: GridSurface;
  ref?: Ref<SheetGridHandle>;
}
