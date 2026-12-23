// Merged cells and frozen rows and columns.
import type * as Y from 'yjs';
import { MAX_FROZEN, MAX_MERGED_CELLS } from '../limits';
import { mergeArea, overlaps, sizeOf } from '../mergeBoxes';
import type { Step } from '../plan';
import { full } from '../room';
import type { SheetMirror } from '../sheetMirror';
import type { Area } from '../types';
import { validArea } from './format';
import { type Context, type Planned, type Prepared, refused } from './plan';
import { setField } from './sheets';

/** The steps that delete every stored merge that reaches into the area, also one rule R6 drops. */
function removals(sheet: SheetMirror, area: Area): Step[] {
  const merges = sheet.map.get('merges') as Y.Map<string>;
  const out: Step[] = [];
  for (const [first, last] of sheet.raw.merges) {
    const found = mergeArea(first, last, sheet.rows, sheet.cols);
    if (found && overlaps(found, area)) {
      // One that another person took away first makes no room.
      const when = () => merges.has(first);
      out.push({ kind: 'work', tracked: true, items: 1, bytes: 0, adds: [['merges', -1]], when, run: () => merges.delete(first) });
    }
  }
  return out;
}

/** The ids of the corners of an area, so that it follows the rows and columns it was chosen on. */
function corners(sheet: SheetMirror, area: Area): { first: string; last: string } | null {
  if (!validArea(sheet, area)) return null;
  return {
    first: `${sheet.rows.at(area.top)}:${sheet.cols.at(area.left)}`,
    last: `${sheet.rows.at(area.bottom)}:${sheet.cols.at(area.right)}`,
  };
}

function onArea(context: Context, sheetId: string, area: Area, act: (sheet: SheetMirror, at: Area, keys: { first: string; last: string }) => Planned): Prepared {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  const keys = corners(sheet, area);
  if (!keys) return refused('area');
  return {
    plan() {
      const target = context.book.sheet(sheetId);
      if (!target) return refused('sheet');
      const now = mergeArea(keys.first, keys.last, target.rows, target.cols);
      return now ? act(target, now, keys) : refused('area');
    },
  };
}

export function merge(context: Context, sheetId: string, area: Area): Prepared {
  return onArea(context, sheetId, area, (sheet, at, { first, last }) => {
    if (sizeOf(at) < 2) return refused('area');
    const gone = removals(sheet, at);
    let covered = sizeOf(at);
    for (const other of sheet.merges().areas) if (!overlaps(other, at)) covered += sizeOf(other);
    if (covered > MAX_MERGED_CELLS || full(context.book, 'merges', 1 - gone.length)) return refused('merges');
    const merges = sheet.map.get('merges') as Y.Map<string>;
    const set: Step = { kind: 'work', tracked: true, items: 2, bytes: 0, adds: [['merges', 1]], run: () => merges.set(first, last) };
    return { steps: [...gone, set] };
  });
}

export function unmerge(context: Context, sheetId: string, area: Area): Prepared {
  return onArea(context, sheetId, area, (sheet, at) => ({ steps: removals(sheet, at) }));
}

export function freeze(context: Context, sheetId: string, rows: number, cols: number): Prepared {
  const allowed = (n: number) => Number.isInteger(n) && n >= 0 && n <= MAX_FROZEN;
  if (!context.book.sheet(sheetId)) return refused('sheet');
  if (!allowed(rows) || !allowed(cols)) return refused('value');
  return {
    plan() {
      const sheet = context.book.sheet(sheetId);
      if (!sheet) return refused('sheet');
      return { steps: [...setField(sheet, 'frozenRows', rows), ...setField(sheet, 'frozenCols', cols)] };
    },
  };
}
