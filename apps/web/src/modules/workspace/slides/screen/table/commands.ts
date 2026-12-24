// What the tools of a table ask of the model: of the chosen cells, and of the whole table where no
// cell is chosen.
import { useState } from 'react';
import type { Refused } from '../../model/actions';
import type { CellAt, CellFormat } from '../../model/actions';
import type { LineValue } from '../../model/styleValues';
import { areaOf, borderParts, cellsIn, type Rect, type Scope } from './area';
import type { Choosing } from './useChoice';
import type { TableGround } from './useTables';

export type Side = 'above' | 'below' | 'left' | 'right';
export type Tracks = 'row' | 'column';
export type Place = 'top' | 'middle' | 'bottom';

/** The line new borders are drawn with. */
export interface Pen {
  color: string;
  width: number;
}

export const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;

export function useTableCommands(ground: TableGround, choosing: Choosing, done: <T>(result: T | Refused) => result is T) {
  const { model, page, announce, closeText } = ground;
  const { actions } = model;
  const { table, rect, keep, clear, focusing } = choosing;
  const [pen, setPen] = useState<Pen>({ color: 'dk1', width: 12_700 });

  /** The chosen rows or columns: how many, and the first and last places. */
  const span = (what: Tracks) => {
    const [first, last] = !rect ? [0, -1] : what === 'row' ? [rect.r1, rect.r2] : [rect.c1, rect.c2];
    return { first, last, count: last - first + 1, tracks: (what === 'row' ? table?.rows : table?.cols) ?? [] };
  };

  const insert = (side: Side) => {
    const what: Tracks = side === 'above' || side === 'below' ? 'row' : 'column';
    const { first, last, count, tracks } = span(what);
    if (!page || !table || !count) return;
    const before = side === 'above' || side === 'left' ? tracks[first].id : (tracks[last + 1]?.id ?? null);
    const add = what === 'row' ? actions.insertRows : actions.insertCols;
    if (done(add(page.id, table.id, before, count))) announce(`${counted(count, what)} inserted`);
  };

  const removeTable = () => {
    if (!page || !table) return;
    closeText();
    if (!done(actions.remove(page.id, [table.id]))) return;
    clear();
    focusing.current = 'slide';
    announce('Table deleted');
  };

  /** With every row or column chosen it is the table that goes. */
  const remove = (what: Tracks) => {
    const { first, last, count, tracks } = span(what);
    if (!page || !table || !rect || !count) return;
    if (count === tracks.length) return removeTable();
    closeText();
    const drop = what === 'row' ? actions.deleteRows : actions.deleteCols;
    if (!done(drop(page.id, table.id, tracks.slice(first, last + 1).map((track) => track.id)))) return;
    // The cell that moves into the place stays chosen.
    const next = (tracks[last + 1] ?? tracks[first - 1]).id;
    const spot: CellAt = what === 'row' ? [next, table.cols[rect.c1].id] : [table.rows[rect.r1].id, next];
    keep(table.id, spot);
    announce(`${counted(count, what)} deleted`);
  };

  const merge = () => {
    if (!page || !table || !rect) return;
    closeText();
    const area = areaOf(table, rect);
    if (!done(actions.merge(page.id, table.id, area))) return;
    keep(table.id, area.from);
    announce(`${cellsIn(table, rect).length} cells merged`);
  };

  const unmerge = () => {
    if (page && table && rect && done(actions.unmerge(page.id, table.id, areaOf(table, rect)))) announce('Cells unmerged');
  };

  const header = () => {
    if (!page || !table) return;
    if (done(actions.setHeaderRow(page.id, table.id, !table.headerRow))) announce(table.headerRow ? 'Header row removed' : 'Header row added');
  };

  /** Two people who delete at once can take every row or column: then there is no cell to work on. */
  const bare = !!table && (table.rows.length === 0 || table.cols.length === 0);
  /** The chosen cells, or all of them. */
  const whole = (): Rect | null => rect ?? (table && !bare ? { r1: 0, c1: 0, r2: table.rows.length - 1, c2: table.cols.length - 1 } : null);

  const format = (change: CellFormat) => {
    const of = whole();
    if (page && table && of) done(actions.formatCells(page.id, table.id, areaOf(table, of), change));
  };

  const border = (scope: Scope) => {
    const of = whole();
    if (!page || !table || !of) return;
    const line: LineValue = { type: 'solid', color: { c: pen.color }, width: pen.width };
    const parts = borderParts(table, of, scope, line);
    if (parts.length) done(actions.formatParts(page.id, table.id, parts));
  };

  const size = (what: Tracks, track: string, value: number) => {
    const set = what === 'row' ? actions.sizeRow : actions.sizeCol;
    if (page && table) done(set(page.id, table.id, track, value));
  };

  const cells = table && rect ? cellsIn(table, rect) : [];
  const all = whole();
  const meant = table && all ? cellsIn(table, all) : [];

  return {
    insert, remove, removeTable, merge, unmerge, header, format, border, size, span, pen, setPen, bare,
    canMerge: cells.length > 1,
    canUnmerge: cells.some((cell) => cell.rowSpan > 1 || cell.colSpan > 1),
    /** Whether there are lines between the cells that are meant. */
    hasInner: meant.length > 1,
    /** Where the words of the meant cells are, if they agree. */
    place: meant.every((cell) => cell.vAlign === meant[0]?.vAlign) ? (meant[0]?.vAlign ?? null) : null,
  };
}
