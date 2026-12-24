// The filter of a sheet: one value, so each change writes the whole of it.
import type * as Y from 'yjs';
import { same } from '../entryList';
import { resolveFilter } from '../filterResolve';
import { isCondition, isFilter, type StoredFilter } from '../filterRule';
import type { FilterCondition } from '../filterTypes';
import { bytesOf, type Step } from '../plan';
import type { SheetMirror } from '../sheetMirror';
import type { Area } from '../types';
import { validArea } from './format';
import { type Context, type Planned, type Prepared, refused, within } from './plan';

/** The step that writes the key, or takes it away. */
export function writeFilter(map: Y.Map<unknown>, filter: StoredFilter | undefined): Step {
  return {
    kind: 'work',
    tracked: true,
    items: 2,
    bytes: filter ? bytesOf(filter) : 0,
    run: () => (filter ? map.set('filter', filter) : map.delete('filter')),
  };
}

/** No step when the key says that already. */
function changedFilter(sheet: SheetMirror, filter: StoredFilter | undefined): Step[] {
  const { map } = sheet;
  if (filter === undefined ? !map.has('filter') : same(map.get('filter'), filter)) return [];
  return [writeFilter(map, filter)];
}

/** The filter of a copy whose live rows and columns have these ids; none where the source reads as none. */
export function copiedFilter(source: SheetMirror, rows: readonly string[], cols: readonly string[]): StoredFilter | undefined {
  const shown = source.filter();
  const stored = source.raw.filter;
  if (!shown || !stored) return undefined;
  const { top, left, bottom, right } = shown.area;
  const conditions = [...shown.cols].map(([col, condition]) => [cols[col - 1], condition] as const);
  const copy: StoredFilter = { top: rows[top - 1], left: cols[left - 1], right: cols[right - 1], cols: Object.fromEntries(conditions) };
  if (stored.bottom !== undefined) copy.bottom = rows[bottom - 1];
  return copy;
}

export function setFilter(context: Context, sheetId: string, area: Area | null, open = false): Prepared {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  if (area && !validArea(sheet, area)) return refused('area');
  const { rows, cols } = sheet;
  const chosen: StoredFilter | null = area && {
    top: rows.at(area.top) as string,
    left: cols.at(area.left) as string,
    right: cols.at(area.right) as string,
    cols: {},
  };
  if (area && chosen && !open) chosen.bottom = rows.at(area.bottom) as string;
  return {
    plan(): Planned {
      const target = context.book.sheet(sheetId);
      if (!target) return refused('sheet');
      if (!chosen) return { steps: changedFilter(target, undefined) };
      // Rows and columns of it that others deleted meanwhile shrink it, as they do a stored one.
      const now = resolveFilter(chosen, target.rows, target.cols)?.area;
      if (!now) return refused('area');
      const next: StoredFilter = { ...chosen, left: target.cols.at(now.left) as string, right: target.cols.at(now.right) as string };
      if (!open) next.bottom = target.rows.at(now.bottom) as string;
      return { steps: changedFilter(target, next) };
    },
  };
}

const given = (map: object) => Object.fromEntries(Object.entries(map).filter(([, value]) => value !== undefined));

/** The condition as it is stored: what is given, in copies the caller does not hold. */
function storable(condition: FilterCondition): unknown {
  return Object.fromEntries(
    Object.entries(given(condition)).map(([key, value]) => {
      if (Array.isArray(value)) return [key, [...value]];
      return [key, key === 'if' && typeof value === 'object' && value !== null ? given(value) : value];
    }),
  );
}

export function setFilterColumn(context: Context, sheetId: string, col: number, condition: FilterCondition | null): Prepared {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  if (!within(col, sheet.cols.count)) return refused('area');
  const next = condition === null ? null : storable(condition);
  if (next !== null && !isCondition(next)) return refused('filter');
  const id = sheet.cols.at(col) as string;
  return {
    plan(): Planned {
      const target = context.book.sheet(sheetId);
      if (!target) return refused('sheet');
      const at = target.cols.numberOf(id);
      if (at === null) return refused('area');
      const stored = target.raw.filter;
      const area = target.filter()?.area;
      if (!stored || !area || at < area.left || at > area.right) return refused('filter');
      // The other conditions stay as stored, also those of columns that are not live now.
      const others = Object.entries(stored.cols).filter(([held]) => held !== id);
      const filter = { ...stored, cols: Object.fromEntries(next === null ? others : [...others, [id, next]]) };
      // The limits count the whole filter.
      if (!isFilter(filter)) return refused('filter');
      return { steps: changedFilter(target, filter) };
    },
  };
}
