// Rows and columns: inserting, deleting, sizing and hiding.
import type * as Y from 'yjs';
import { newId } from '../ids';
import { MAX_AXIS_IDS, MAX_DELETED_IDS, MAX_PROPS, MAX_SHEET_COLS, MAX_SHEET_ROWS, MAX_SIZE_PX, TRANSACTION_ITEMS } from '../limits';
import type { Step, Write } from '../plan';
import type { SheetMirror } from '../sheetMirror';
import type { AxisProps } from '../types';
import { insertIds } from './axis';
import { type Context, type Planned, type Prepared, refused, within } from './plan';

export type Axis = 'rows' | 'cols';

const SIDES = {
  rows: { deleted: 'deletedRows', props: 'rowProps', max: MAX_SHEET_ROWS, full: 'rows', side: 'rows' },
  cols: { deleted: 'deletedCols', props: 'colProps', max: MAX_SHEET_COLS, full: 'columns', side: 'cols' },
} as const;

/** The workbook's ids, live and deleted: what the server counts. */
export function axisIds({ book }: Context): number {
  let held = 0;
  for (const sheet of book.all.values()) held += sheet.rows.items + sheet.cols.items;
  return held;
}

export function insertLines(context: Context, sheetId: string, axis: Axis, before: number, count: number): Prepared {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  const lines = sheet[axis];
  if (!within(before, lines.count + 1) || !Number.isInteger(count) || count < 1) return refused('area');
  const { max, full } = SIDES[axis];
  if (count > max) return refused(full);
  const neighbour = lines.at(before) ?? null;
  return {
    plan(): Planned {
      const target = context.book.sheet(sheetId);
      if (!target) return refused('sheet');
      if (target[axis].items + count > max) return refused(full);
      if (axisIds(context) + count > MAX_AXIS_IDS) return refused('axisIds');
      const ids = Array.from({ length: count }, newId);
      return { steps: insertIds(target[axis], target.map.get(axis) as Y.Array<unknown>, neighbour, ids) };
    },
  };
}

/** The ids of the lines `from` to `to`, or null when they are not all there. */
export function lineIds(sheet: SheetMirror, axis: Axis, from: number, to: number): string[] | null {
  const lines = sheet[axis];
  if (!within(from, lines.count) || !within(to, lines.count) || to < from) return null;
  return Array.from({ length: to - from + 1 }, (_, i) => lines.at(from + i) as string);
}

/** The writes that delete every entry of these rows or columns. */
function clearEntries(sheet: SheetMirror, axis: Axis, ids: readonly string[]): Step[] {
  const { props, side } = SIDES[axis];
  const out: Step[] = (['cells', 'cellStyles'] as const).map((list) => {
    const keys = ids.flatMap((id) => [...(sheet[list].lines?.[side].get(id) ?? [])]);
    return { kind: 'entries', sheet: sheet.id, list, writes: keys.map((key): Write => [key, null]) };
  });
  const lines = ids.filter((id) => sheet[props].values.has(id));
  out.push({ kind: 'entries', sheet: sheet.id, list: props, writes: lines.map((id): Write => [id, null]) });
  return out;
}

export function deleteLines(context: Context, sheetId: string, axis: Axis, from: number, to: number): Prepared {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  const ids = lineIds(sheet, axis, from, to);
  if (!ids) return refused('area');
  return {
    plan(): Planned {
      const target = context.book.sheet(sheetId);
      if (!target) return refused('sheet');
      // Without the ones another person deleted in the meantime.
      const live = ids.filter((id) => target[axis].numberOf(id) !== null);
      let flagged = 0;
      for (const other of context.book.all.values()) flagged += other.rows.deleted.items + other.cols.deleted.items;
      if (flagged + live.length > MAX_DELETED_IDS) return refused('axisIds');
      const steps: Step[] = [];
      for (let at = 0; at < live.length; at += TRANSACTION_ITEMS) {
        const part = live.slice(at, at + TRANSACTION_ITEMS);
        steps.push({ kind: 'ids', sheet: sheetId, list: SIDES[axis].deleted, ids: part }, ...clearEntries(target, axis, part));
      }
      return { steps };
    },
  };
}

/** Changes the props of the lines `from` to `to`; a line left without any loses its entry. */
function changeProps(
  context: Context,
  sheetId: string,
  axis: Axis,
  from: number,
  to: number,
  change: (props: AxisProps) => void,
): Prepared {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  const ids = lineIds(sheet, axis, from, to);
  if (!ids) return refused('area');
  const list = SIDES[axis].props;
  return {
    plan(): Planned {
      const target = context.book.sheet(sheetId);
      if (!target) return refused('sheet');
      const { values } = target[list];
      const writes: Write[] = [];
      let added = 0;
      for (const id of ids) {
        const old = values.get(id);
        const next: AxisProps = { ...old };
        change(next);
        const empty = Object.keys(next).length === 0;
        if (empty ? old === undefined : old && old.size === next.size && old.hidden === next.hidden && old.style === next.style) continue;
        added += (empty ? 0 : 1) - target[list].holding(id).length;
        writes.push([id, empty ? null : next]);
      }
      let held = 0;
      for (const other of context.book.all.values()) held += other.rowProps.items + other.colProps.items;
      if (added > 0 && held + added > MAX_PROPS) return refused('props');
      return { steps: [{ kind: 'entries', sheet: sheetId, list, writes }] };
    },
  };
}

export function resizeLines(context: Context, sheetId: string, axis: Axis, from: number, to: number, size: number | null): Prepared {
  if (size !== null && !(size > 0 && size <= MAX_SIZE_PX)) return refused('value');
  return changeProps(context, sheetId, axis, from, to, (props) => {
    if (size === null) delete props.size;
    else props.size = size;
  });
}

export function hideLines(context: Context, sheetId: string, axis: Axis, from: number, to: number, hidden: boolean): Prepared {
  return changeProps(context, sheetId, axis, from, to, (props) => {
    if (hidden) props.hidden = true;
    else delete props.hidden;
  });
}
