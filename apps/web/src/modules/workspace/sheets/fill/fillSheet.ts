/** A fill written into the open sheet as one step to undo. */
import { holdsHidden, SOME_HIDDEN } from '../filter/hiddenSelection';
import { MAX_CELLS } from '../model/limits';
import { canonical } from '../model/styles';
import { cellName } from '../grid/columnName';
import type { FillTarget } from '../grid/fillHandle';
import { mergeIndex } from '../grid/mergeIndex';
import { sameArea } from '../grid/selection';
import type { ActionReturn, Area, SheetView, StoredCell } from '../model/types';
import { inTurn } from '../paste/inTurn';
import { areasNow, boundsNow, idsOf, type AreaIds } from '../paste/lines';
import { blocks, exactly, taken, type Styled } from '../paste/pasteStyles';
import type { Controller } from '../screen/controller';
import { REFUSAL_TEXT, STILL_WRITING } from '../screen/refusalText';
import { copiedContent, cutsArray } from './fillContent';
import { seriesOf, type SeriesMode } from './series';

/** What a fill did, and the selection it is said for. */
export interface Report {
  text: string;
  area: Area;
}

export type Say = (report: Report) => void;

/** The source of a drag by ids: others may insert or delete lines before it is released. */
export interface Held extends AreaIds {
  sheet: string;
}

export function holdSource(c: Controller): Held {
  const view = c.view();
  return { sheet: view.id, ...idsOf(view, c.selection().area) };
}

interface Fill extends FillTarget {
  /** The source lines as they stand, in order. */
  rows: number[];
  cols: number[];
  mode: SeriesMode;
}

const range = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

const span = (rows: number[], cols: number[]): Area => ({ top: rows[0], left: cols[0], bottom: rows[rows.length - 1], right: cols[cols.length - 1] });

const union = (a: Area, b: Area): Area => ({
  top: Math.min(a.top, b.top),
  left: Math.min(a.left, b.left),
  bottom: Math.max(a.bottom, b.bottom),
  right: Math.max(a.right, b.right),
});

/** Writes the fill, and answers once it is done with where its source and its target are then. */
function write(c: Controller, { rows, cols, direction, to, mode }: Fill, done: (source: AreaIds, target: AreaIds) => void): void {
  if (c.readOnly || c.editing.edit) return;
  if (c.progress) return c.say(STILL_WRITING, 'cell');
  const { model } = c.workbook!;
  const view = c.view();
  const sheet = view.id;
  const vertical = direction === 'down' || direction === 'up';
  const back = direction === 'up' || direction === 'left';
  const along = vertical ? rows : cols;
  const first = along[0];
  const last = along[along.length - 1];
  // The end of the sheet ends the fill.
  const lines = back ? range(Math.max(to, 1), first - 1) : range(last + 1, Math.min(to, vertical ? view.rowCount : view.colCount));
  if (!lines.length) return;
  const targetRows = vertical ? lines : rows;
  const targetCols = vertical ? cols : lines;

  const source = span(rows, cols);
  const target = span(targetRows, targetCols);
  if (holdsHidden(c, view, union(source, target))) return c.say(SOME_HIDDEN, 'cell');
  if (mergeIndex(view.merges).within(union(source, target)).length) return c.say(REFUSAL_TEXT.merged, 'cell');
  if (targetRows.length * targetCols.length > MAX_CELLS) return c.say(REFUSAL_TEXT.cells, 'cell');
  if (cutsArray(model, view, source, target)) return c.say(REFUSAL_TEXT.arrayFormula, 'cell');

  const sourceCell = (across: number, from: number) => (vertical ? { row: along[from], col: across } : { row: across, col: along[from] });
  const series = new Map(
    (vertical ? cols : rows).map((across) => {
      const cells = along.map((_, i) => {
        const at = sourceCell(across, i);
        return { stored: view.cellAt(at.row, at.col), numFmt: view.styleAt(at.row, at.col)?.numFmt };
      });
      return [across, { cells, at: seriesOf(cells, { locale: model.raw.locale, mode }) }];
    }),
  );

  const values: [number, number, StoredCell | null][] = [];
  const styled: Styled[] = [];
  targetRows.forEach((row, down) => {
    targetCols.forEach((col, right) => {
      const [across, line] = vertical ? [col, row] : [row, col];
      const { cells, at } = series.get(across)!;
      const place = back ? line - first : along.length + line - last - 1;
      const { from, value } = at(place);
      const origin = sourceCell(across, from);
      values.push([row, col, value ?? copiedContent(model, view, cells[from].stored, origin, { row, col })]);
      const style = taken(view.styleAt(origin.row, origin.col));
      if (canonical(style) !== canonical(view.styleAt(row, col) ?? {})) styled.push({ row: down, col: right, style });
    });
  });

  const sourceIds = { rows: rows.map((row) => view.rowAt(row) as string), cols: cols.map((col) => view.colAt(col) as string) };
  const targetIds = { rows: targetRows.map((row) => view.rowAt(row) as string), cols: targetCols.map((col) => view.colAt(col) as string) };
  const step = model.oneStep();
  const steps = function* (): Generator<ActionReturn> {
    yield step.setCells(sheet, values);
    for (const block of blocks(styled)) {
      // Asked again after each: lines may have moved while the last one was written.
      for (let n = 0, now = areasNow(view, targetIds, block.area); n < now.length; n += 1, now = areasNow(view, targetIds, block.area)) {
        yield step.setStyle(sheet, now[n], exactly(block.style));
      }
    }
  };
  c.run(
    () => inTurn(steps()),
    'cell',
    () => {
      if (c.sheetId === sheet) done(sourceIds, targetIds);
    },
  );
}

function sayFilled(c: Controller, view: SheetView, target: AreaIds, say: Say): void {
  const area = boundsNow(view, target);
  if (!area) return;
  const from = cellName({ row: area.top, col: area.left });
  const to = cellName({ row: area.bottom, col: area.right });
  say({ text: from === to ? `Filled ${from}` : `Filled ${from} to ${to}`, area: c.selection().area });
}

/** After a drag or a double click: source and target are selected together, the active cell stays. */
function writeAndSelect(c: Controller, fill: Fill, say: Say): void {
  write(c, fill, (source, target) => {
    const view = c.view();
    const before = boundsNow(view, source);
    const added = boundsNow(view, target);
    const { active, anchor, area } = c.selection();
    // A selection made while a large fill was written is left alone.
    if (before && added && sameArea(area, before)) {
      c.after.focusGrid = true;
      c.place({ active, anchor, area: union(before, added), whole: null });
    }
    sayFilled(c, view, target, say);
  });
}

/** The handle was released at `target`. */
export function fillDragged(c: Controller, held: Held, target: FillTarget, counting: boolean, say: Say): void {
  if (!c.workbook || c.sheetId !== held.sheet) return;
  const view = c.view();
  const rows = held.rows.map((id) => view.rowOf(id)).filter((row) => row !== null);
  const cols = held.cols.map((id) => view.colOf(id)).filter((col) => col !== null);
  if (rows.length && cols.length) writeAndSelect(c, { ...target, rows, cols, mode: counting ? 'count' : 'series' }, say);
}

/** A double click on the handle: down as far as the column beside the selection is filled. */
export function fillBeside(c: Controller, say: Say): void {
  const view = c.view();
  const { area, whole } = c.selection();
  if (whole) return;
  for (const col of [area.left - 1, area.right + 1]) {
    if (col < 1 || col > view.colCount) continue;
    let to = area.bottom;
    while (to < view.rowCount && view.cellAt(to + 1, col) !== undefined) to += 1;
    if (to === area.bottom) continue;
    return writeAndSelect(c, { direction: 'down', to, rows: range(area.top, area.bottom), cols: range(area.left, area.right), mode: 'series' }, say);
  }
}

/** Ctrl+D and Ctrl+R: a copy of the first line, or of the one before a selection of one line. */
export function fillKeyed(c: Controller, direction: 'down' | 'right', say: Say): void {
  const { area } = c.selection();
  const [first, last] = direction === 'down' ? [area.top, area.bottom] : [area.left, area.right];
  const source = first < last ? first : first - 1;
  if (source < 1) return;
  const rows = direction === 'down' ? [source] : range(area.top, area.bottom);
  const cols = direction === 'right' ? [source] : range(area.left, area.right);
  write(c, { direction, to: last, rows, cols, mode: 'copy' }, (_, target) => sayFilled(c, c.view(), target, say));
}
