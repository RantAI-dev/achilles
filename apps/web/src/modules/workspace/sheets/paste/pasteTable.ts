/** A table written into the sheet at the selection, as one step to undo. */
import { describeClip } from '../clipboard/describeClip';
import { planPaste } from '../clipboard/planPaste';
import type { ClipTable } from '../clipboard/types';
import { holdsHidden, SOME_HIDDEN } from '../filter/hiddenSelection';
import { anchorOf, growToMerges } from '../grid/selection';
import type { GridSelection } from '../grid/types';
import { canonical } from '../model/styles';
import type { ActionReturn, Area, SheetActions, SheetView, StoredCell } from '../model/types';
import type { Controller } from '../screen/controller';
import { STILL_WRITING } from '../screen/refusalText';
import type { Extra } from './clipData';
import { inTurn } from './inTurn';
import { areasNow, boundsNow, idsOf, type AreaIds } from './lines';
import { arraySize, contentFor, type Origin, type PasteContext } from './pastedCell';
import { blocks, exactly, taken, type Styled } from './pasteStyles';
import { NO_ROOM, NO_VALUE_YET, notPasted } from './words';

export interface Incoming {
  table: ClipTable;
  origin: Origin;
  values: boolean;
  stands: PasteContext['stands'];
  extra?: Extra;
}

/** For a paste that does not go where the selection is now, as part of a step that has begun. */
export interface Into {
  step: SheetActions;
  view: SheetView;
  selection: GridSelection;
}

/**
 * A selection of whole lines is as long as the sheet on its open side, where a copy that was cut to
 * the used cells would repeat. Only one value fills such a selection.
 */
function targetOf(table: ClipTable, { area, whole }: GridSelection): Area {
  if (!whole || (table.rows === 1 && table.cols === 1)) return area;
  const bottom = whole === 'rows' ? area.bottom : area.top;
  return { top: area.top, left: area.left, bottom, right: whole === 'cols' ? area.right : area.left };
}

/** Adds the lines that are missing at the end of the sheet, and their ids to the area's. */
export function* grow(
  step: SheetActions,
  view: SheetView,
  missing: { missingRows: number; missingCols: number },
  ids: AreaIds,
): Generator<ActionReturn> {
  if (missing.missingRows) {
    const total = view.rowCount;
    const last = view.rowAt(total) as string;
    yield step.insertRows(view.id, total + 1, missing.missingRows);
    const base = view.rowReach(last)?.through ?? total;
    for (let n = 1; n <= missing.missingRows; n += 1) ids.rows.push(view.rowAt(base + n) as string);
  }
  if (missing.missingCols) {
    const total = view.colCount;
    const last = view.colAt(total) as string;
    yield step.insertCols(view.id, total + 1, missing.missingCols);
    const base = view.colReach(last)?.through ?? total;
    for (let n = 1; n <= missing.missingCols; n += 1) ids.cols.push(view.colAt(base + n) as string);
  }
}

/** Selects what was pasted and brings it into view, unless another sheet is looked at by now. */
export function show(c: Controller, sheet: string, ids: AreaIds): void {
  if (c.sheetId !== sheet) return;
  const view = c.view();
  const area = boundsNow(view, ids);
  if (!area) return;
  const active = anchorOf(view.merges, { row: area.top, col: area.left });
  c.after.reveal = true;
  c.place({ active, anchor: active, area: growToMerges(area, view.merges), whole: null });
}

/** The places of the table that its array formulas fill, which are not written. */
function arrayCovered(context: Pick<PasteContext, 'model'>, table: ClipTable, stands: PasteContext['stands']): Set<string> {
  const covered = new Set<string>();
  if (!stands) return covered;
  for (const [key, cell] of table.cells) {
    if (typeof cell.stored !== 'object') continue;
    const [row, col] = key.split(':').map(Number);
    const size = arraySize(context, cell.stored.to, stands(row, col));
    for (let down = 0; down <= Math.min(size.down, table.rows - row); down += 1) {
      for (let along = 0; along <= Math.min(size.along, table.cols - col); along += 1) {
        if (down || along) covered.add(`${row + down}:${col + along}`);
      }
    }
  }
  return covered;
}

const underMerge = (merges: readonly Area[], row: number, col: number): boolean => {
  const anchor = anchorOf(merges, { row, col });
  return anchor.row !== row || anchor.col !== col;
};

/** `also` is said after the paste, with what could not be taken over. */
export function pasteTable(c: Controller, { table, origin, values, stands, extra }: Incoming, also?: string, into?: Into): void {
  if (c.progress) return c.say(STILL_WRITING, 'cell');
  const { model } = c.workbook!;
  const view = into?.view ?? c.view();
  const sheet = view.id;
  const clip = values ? { ...table, merges: [] } : table;
  const selection = into?.selection ?? c.selection();
  const plan = planPaste(clip, targetOf(clip, selection), { rows: view.rowCount, cols: view.colCount, merges: view.merges });
  if (!plan.ok) return c.say(NO_ROOM[plan.reason], 'cell');
  // What would be written may reach further down than what is selected.
  if (holdsHidden(c, view, selection.area) || holdsHidden(c, view, plan.area)) return c.say(SOME_HIDDEN, 'cell');

  const { area } = plan;
  const ids = idsOf(view, area);
  const rich = !values && origin !== 'text';
  const dropped = new Set(describeClip(table).dropped);
  if (values) {
    dropped.delete('formulas');
    dropped.delete('merges');
  }
  const context: PasteContext = {
    model,
    view,
    text: c.text,
    today: c.today(),
    origin,
    values,
    source: table.source,
    stands,
    covered: values ? new Set() : arrayCovered({ model }, table, stands),
    unknown: extra && new Set(extra.unknown),
    kept: extra?.kept,
  };
  let leftUnknown = false;
  const step = into?.step ?? model.oneStep();
  const local = (a: Area): Area => ({ top: a.top - area.top, left: a.left - area.left, bottom: a.bottom - area.top, right: a.right - area.left });

  // An expression, not a declaration: only so does it know that the plan is one that goes ahead.
  const write = function* (): Generator<ActionReturn> {
    yield* grow(step, view, plan, ids);
    const bounds = boundsNow(view, ids);
    if (!values && bounds && plan.removeMerges.length) yield step.unmerge(sheet, bounds);

    const cells: [number, number, StoredCell | null][] = [];
    const wanted: { row: number; col: number; style?: Styled['style']; numFmt?: string }[] = [];
    for (const pasted of plan.cells()) {
      const at = { row: pasted.row - area.top, col: pasted.col - area.left };
      const row = view.rowOf(ids.rows[at.row]);
      const col = view.colOf(ids.cols[at.col]);
      // Deleted by another, or, for values alone, a place that a merge hides.
      if (row === null || col === null || (values && underMerge(view.merges, row, col))) continue;
      const content = contentFor(context, pasted.cell, pasted.tableRow, pasted.tableCol, { sheet, row, col });
      if (content.dropped) dropped.add(content.dropped);
      if (content.unknown) leftUnknown = true;
      if (content.value !== undefined) cells.push([row, col, content.value]);
      if (rich) {
        const style = taken(pasted.cell?.style);
        // A text read as a percent or a date needs the format that shows it so.
        wanted.push({ ...at, style: content.numFmt && !style.numFmt ? { ...style, numFmt: content.numFmt } : style });
      } else if (content.numFmt) wanted.push({ ...at, numFmt: content.numFmt });
    }
    if (cells.length) yield step.setCells(sheet, cells);

    for (const merge of plan.addMerges) {
      const [now, more] = areasNow(view, ids, local(merge));
      if (now && !more) yield step.merge(sheet, now);
    }

    const styled: Styled[] = [];
    for (const { row: down, col: along, style, numFmt } of wanted) {
      const row = view.rowOf(ids.rows[down]);
      const col = view.colOf(ids.cols[along]);
      if (row === null || col === null) continue;
      const current = view.styleAt(row, col) ?? {};
      const next = style ?? { ...current, numFmt };
      if (canonical(next) !== canonical(current)) styled.push({ row: down, col: along, style: next });
    }
    for (const block of blocks(styled)) {
      // Asked again after each: lines may have moved while the last one was written.
      for (let n = 0, now = areasNow(view, ids, block.area); n < now.length; n += 1, now = areasNow(view, ids, block.area)) {
        yield step.setStyle(sheet, now[n], exactly(block.style));
      }
    }
  };

  c.run(
    () => inTurn(write()),
    'cell',
    () => {
      show(c, sheet, ids);
      if (also) c.notify(also);
      if (dropped.size) c.notify(notPasted(dropped));
      if (leftUnknown) c.notify(NO_VALUE_YET);
    },
  );
}
