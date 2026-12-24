// What the screen can do to the deck. Each call is one step for undo. A call that has nothing to do,
// or whose values are not of the document, writes nothing.
import type * as Y from 'yjs';
import {
  planCellForTyping, planFormatCells, planMerge, planUnmerge, type CellArea, type CellAt, type CellFormat,
} from './cellActions';
import type { Frame, LineEnd } from '../deck';
import { planGroup, planOrder, planUngroup, type Order } from './arrangeActions';
import { planAddImage, planAddLine, planAddShape, planAddText, planDuplicate, planFormat, planPlace, planRemove } from './boxActions';
import { planCopyBackground, planSetBackground, planSetBackgroundPicture, planSetSize, planSetTheme, planSetThemeColors, planSetThemeFonts, type Theme } from './deckActions';
import type { ColorScheme, Fonts, Transition } from './keyValues';
import { planSetLayout } from './layoutActions';
import { planSetLine } from './lineActions';
import {
  planAddSlide, planDeleteSlides, planDuplicateSlides, planMoveSlides, planSetHidden, planSetName, planSetTransition,
} from './slideActions';
import type { ColorValue, Dash, FillValue, LineValue, LinkValue } from './styleValues';
import { planAddTable, planDelete, planInsert, planSetHeaderRow, planSize } from './tableActions';
import type { DeckReading } from './deckModel';
import type { Plan } from './writer';

/** What an action would take over its limit. Nothing of it is written. */
export type Limited = 'slides' | 'pages' | 'elements' | 'pageElements' | 'cells' | 'images' | 'blocks' | 'bytes' | 'text' | 'table';
export interface Refused { refused: Limited }

export type { CellArea, CellAt, CellFormat, Order, Theme };
export type Flip = 'h' | 'v' | 'hv' | null;
export interface Placed { frame: Frame; rot: number; flip: Flip }
/** One or several parts of an outline; `none` takes it away. */
export interface LinePart { none?: true; color?: ColorValue; width?: number; dash?: Dash | 'solid'; start?: LineEnd; end?: LineEnd }
export interface NewPicture { src: string; width: number; height: number }
/** `null` deletes a key that may be absent; a key that is left out stays. */
export interface BoxFormat {
  fill?: FillValue | null;
  stroke?: LineValue | null;
  vAlign?: 'top' | 'middle' | 'bottom' | null;
  inset?: readonly [number, number, number, number] | null;
  fit?: 'none' | 'grow' | readonly [number, number] | null;
  ends?: readonly [LineEnd, LineEnd] | null;
  geom?: string | null;
  adjust?: readonly number[] | null;
  crop?: readonly [number, number, number, number] | null;
  alpha?: number | null;
  link?: LinkValue | null;
  alt?: string | null;
  name?: string | null;
}

export interface DeckActions {
  /** After the slide `after`, or first. Without a layout, that of `after`, or the first one. */
  addSlide(after: string | null, layout?: string): string | null | Refused;
  duplicateSlides(ids: readonly string[]): string[] | Refused;
  deleteSlides(ids: readonly string[]): Refused | undefined;
  /** Before the slide `before`, or to the end. */
  moveSlides(ids: readonly string[], before: string | null): Refused | undefined;
  setHidden(ids: readonly string[], on: boolean): Refused | undefined;
  setSlideName(id: string, name: string): Refused | undefined;
  /**
   * Placeholders find theirs by role and family, those the layout has more are added, and one it has
   * no room for goes when nothing was done with it, else it stays where it was.
   */
  setLayout(ids: readonly string[], layout: string): Refused | undefined;
  setTransition(ids: readonly string[], transition: Transition | null): Refused | undefined;
  addText(page: string, frame: Frame): string | null | Refused;
  addShape(page: string, geom: string, frame: Frame): string | null | Refused;
  addLine(page: string, geom: string, frame: Frame, flip: Flip): string | null | Refused;
  addImage(page: string, picture: NewPicture, frame: Frame): string | null | Refused;
  duplicate(page: string, ids: readonly string[], by: readonly [number, number]): string[] | Refused;
  remove(page: string, ids: readonly string[]): Refused | undefined;
  /** A table given another width or height has its columns or rows sized with it. */
  place(page: string, changes: ReadonlyMap<string, Placed>): Refused | undefined;
  format(page: string, ids: readonly string[], change: BoxFormat): Refused | undefined;
  /** Each box keeps what of its outline is not named; only lines have ends. */
  setLine(page: string, ids: readonly string[], part: LinePart): Refused | undefined;
  /** Boxes moved together keep their order. A step goes past the next box that is shown. */
  order(page: string, ids: readonly string[], how: Order): Refused | undefined;
  /** Groups the boxes, with all that is grouped with them. */
  group(page: string, ids: readonly string[]): string | null | Refused;
  /** Ends the groups the boxes are in. */
  ungroup(page: string, ids: readonly string[]): Refused | undefined;
  /** Of slides, layouts and masters; `null` goes back to the one inherited. */
  setBackground(ids: readonly string[], fill: FillValue | null): Refused | undefined;
  /** The own background of `from`, or its having none, for the others. */
  copyBackground(from: string, ids: readonly string[]): Refused | undefined;
  /** As `setBackground`, with a picture that covers the page. */
  setBackgroundPicture(ids: readonly string[], picture: NewPicture): Refused | undefined;
  setTheme(master: string, theme: Theme): Refused | undefined;
  /** One colour or several of a master's theme; the others stay. */
  setThemeColors(master: string, colors: Partial<ColorScheme>): Refused | undefined;
  setThemeFonts(master: string, fonts: Partial<Fonts>): Refused | undefined;
  /** Of every page. No box moves. */
  setSize(size: readonly [number, number]): Refused | undefined;
  /** The rows and columns share the frame alike. */
  addTable(page: string, rows: number, cols: number, frame: Frame): string | null | Refused;
  /** Before the row `before`, or to the end, with the size of the row before. */
  insertRows(page: string, table: string, before: string | null, count: number): string[] | Refused;
  insertCols(page: string, table: string, before: string | null, count: number): string[] | Refused;
  /** Not all of them: a table without a row or column is removed with `remove`. */
  deleteRows(page: string, table: string, rows: readonly string[]): Refused | undefined;
  deleteCols(page: string, table: string, cols: readonly string[]): Refused | undefined;
  sizeRow(page: string, table: string, row: string, size: number): Refused | undefined;
  sizeCol(page: string, table: string, col: string, size: number): Refused | undefined;
  formatCells(page: string, table: string, area: CellArea, change: CellFormat): Refused | undefined;
  /** One cell over the area. Each merge the area touches ends. */
  merge(page: string, table: string, area: CellArea): Refused | undefined;
  unmerge(page: string, table: string, area: CellArea): Refused | undefined;
  setHeaderRow(page: string, table: string, on: boolean): Refused | undefined;
  /** The key of the cell to type into, for a covered one that of the cell covering it; a missing one is made first. */
  cellForTyping(page: string, table: string, row: string, col: string): string | null | Refused;
}

/** What an action is planned on. */
export interface View { doc: Y.Doc; read: DeckReading; random: () => bigint }
export type Planned<T> = Plan<T> | Refused | null;
export type Submit = <T>(plan: (view: View) => Planned<T>, none: T) => T | Refused;

export function createActions(submit: Submit): DeckActions {
  return {
    addSlide: (after, layout) => submit<string | null>((view) => planAddSlide(view, after, layout), null),
    duplicateSlides: (ids) => submit<string[]>((view) => planDuplicateSlides(view, ids), []),
    deleteSlides: (ids) => submit((view) => planDeleteSlides(view, ids), undefined),
    moveSlides: (ids, before) => submit((view) => planMoveSlides(view, ids, before), undefined),
    setHidden: (ids, on) => submit((view) => planSetHidden(view, ids, on), undefined),
    setSlideName: (id, name) => submit((view) => planSetName(view, id, name), undefined),
    setLayout: (ids, layout) => submit((view) => planSetLayout(view, ids, layout), undefined),
    setTransition: (ids, transition) => submit((view) => planSetTransition(view, ids, transition), undefined),
    addText: (page, frame) => submit<string | null>((view) => planAddText(view, page, frame), null),
    addShape: (page, geom, frame) => submit<string | null>((view) => planAddShape(view, page, geom, frame), null),
    addLine: (page, geom, frame, flip) => submit<string | null>((view) => planAddLine(view, page, geom, frame, flip), null),
    addImage: (page, picture, frame) => submit<string | null>((view) => planAddImage(view, page, picture, frame), null),
    duplicate: (page, ids, by) => submit<string[]>((view) => planDuplicate(view, page, ids, by), []),
    remove: (page, ids) => submit((view) => planRemove(view, page, ids), undefined),
    place: (page, changes) => submit((view) => planPlace(view, page, changes), undefined),
    format: (page, ids, change) => submit((view) => planFormat(view, page, ids, change), undefined),
    setLine: (page, ids, part) => submit((view) => planSetLine(view, page, ids, part), undefined),
    order: (page, ids, how) => submit((view) => planOrder(view, page, ids, how), undefined),
    group: (page, ids) => submit<string | null>((view) => planGroup(view, page, ids), null),
    ungroup: (page, ids) => submit((view) => planUngroup(view, page, ids), undefined),
    setBackground: (ids, fill) => submit((view) => planSetBackground(view, ids, fill), undefined),
    copyBackground: (from, ids) => submit((view) => planCopyBackground(view, from, ids), undefined),
    setBackgroundPicture: (ids, picture) => submit((view) => planSetBackgroundPicture(view, ids, picture), undefined),
    setTheme: (master, theme) => submit((view) => planSetTheme(view, master, theme), undefined),
    setThemeColors: (master, colors) => submit((view) => planSetThemeColors(view, master, colors), undefined),
    setThemeFonts: (master, fonts) => submit((view) => planSetThemeFonts(view, master, fonts), undefined),
    setSize: (size) => submit((view) => planSetSize(view, size), undefined),
    addTable: (page, rows, cols, frame) => submit<string | null>((view) => planAddTable(view, page, rows, cols, frame), null),
    insertRows: (page, table, before, count) => submit<string[]>((view) => planInsert(view, page, table, 'rows', before, count), []),
    insertCols: (page, table, before, count) => submit<string[]>((view) => planInsert(view, page, table, 'cols', before, count), []),
    deleteRows: (page, table, rows) => submit((view) => planDelete(view, page, table, 'rows', rows), undefined),
    deleteCols: (page, table, cols) => submit((view) => planDelete(view, page, table, 'cols', cols), undefined),
    sizeRow: (page, table, row, size) => submit((view) => planSize(view, page, table, 'rows', row, size), undefined),
    sizeCol: (page, table, col, size) => submit((view) => planSize(view, page, table, 'cols', col, size), undefined),
    formatCells: (page, table, area, change) => submit((view) => planFormatCells(view, page, table, area, change), undefined),
    merge: (page, table, area) => submit((view) => planMerge(view, page, table, area), undefined),
    unmerge: (page, table, area) => submit((view) => planUnmerge(view, page, table, area), undefined),
    setHeaderRow: (page, table, on) => submit((view) => planSetHeaderRow(view, page, table, on), undefined),
    cellForTyping: (page, table, row, col) => submit<string | null>((view) => planCellForTyping(view, page, table, row, col), null),
  };
}
