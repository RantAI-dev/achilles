// The tabs: adding, duplicating, renaming, deleting, moving, colouring and hiding sheets.
import * as Y from 'yjs';
import { newId } from '../ids';
import { BATCH_IDS, MAX_FORMULA_UTF16, MAX_NAME_KEY_BYTES, MAX_SHEET_NAME_UTF16, TRANSACTION_ITEMS } from '../limits';
import type { StoredFilter } from '../filterRule';
import type { Step, Write } from '../plan';
import { type Adds, full } from '../room';
import { copiedFormula } from '../shiftTokens';
import { ENTRY_LISTS, ID_LISTS, type SheetMirror } from '../sheetMirror';
import type { AxisProps, StoredCell } from '../types';
import { cellRefusal } from '../validate';
import { copiedFilter, writeFilter } from './filter';
import { type Context, type Planned, type Prepared, refused } from './plan';

const SEED_ROWS = 1_000;
const SEED_COLS = 26;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const BARRED = /[[\]:*?/\\`\p{Cc}]/u;

export const validName = (name: string): boolean =>
  name.length > 0 && name.length <= MAX_SHEET_NAME_UTF16 && !BARRED.test(name) && !name.startsWith("'") && !name.endsWith("'");

const work = (run: () => void, items = 1, tracked = true, bytes = 0, adds?: Adds): Step => ({ kind: 'work', tracked, items, bytes, adds, run });

/** The visible sheets of the workbook. */
const visible = ({ book }: Context): string[] => book.raw.order.filter((id) => book.raw.sheets.get(id)?.state === 'visible');

/** The content of a sheet to be made. */
interface Content {
  fields: Record<string, string | number>;
  rows: string[];
  cols: string[];
  entries: Partial<Record<(typeof ENTRY_LISTS)[number], Write[]>>;
  merges: [first: string, last: string][];
  names: [key: string, formula: string][];
  filter?: StoredFilter;
}

/** Why the workbook has no room for another sheet with this content. */
function roomFor({ book }: Context, content: Content) {
  const count = (list: (typeof ENTRY_LISTS)[number]) => content.entries[list]?.length ?? 0;
  const needed: Adds = [
    ['sheets', 1],
    ['tabs', 1],
    ['axisIds', content.rows.length + content.cols.length],
    ['cells', count('cells')],
    ['cellStyles', count('cellStyles')],
    ['props', count('rowProps') + count('colProps')],
    ['merges', content.merges.length],
    ['names', content.names.length],
  ];
  for (const [what, more] of needed) {
    const reason = full(book, what, more);
    if (reason) return refused(reason);
  }
  return null;
}

/**
 * The steps that make a sheet (W2): the Map with its nine types, then the batches of its ids, then
 * the ids, all outside undo; then its content and its place in `order`, which undo takes back.
 */
function makeSheet({ book }: Context, id: string, content: Content, after: string | null): Step[] {
  const map = new Y.Map<unknown>();
  const axes = (['rows', 'cols'] as const).map((axis) => ({
    axis,
    batches: Array.from({ length: Math.ceil(content[axis].length / BATCH_IDS) }, (_, i) => ({
      batch: new Y.Array<unknown>(),
      ids: content[axis].slice(i * BATCH_IDS, (i + 1) * BATCH_IDS),
    })),
  }));
  const steps: Step[] = [
    work(
      () => {
        book.roots.sheets.set(id, map);
        for (const key of [...ID_LISTS, ...ENTRY_LISTS]) map.set(key, new Y.Array());
        map.set('merges', new Y.Map());
        for (const [key, value] of Object.entries(content.fields)) map.set(key, value);
      },
      1,
      false,
    ),
    { kind: 'break' },
    work(
      () => {
        for (const { axis, batches } of axes) (map.get(axis) as Y.Array<unknown>).push(batches.map(({ batch }) => batch));
      },
      axes.reduce((sum, { batches }) => sum + batches.length, 0),
      false,
    ),
    { kind: 'break' },
    // One batch a piece, so that the ids of a long sheet go out in updates of bounded size.
    ...axes.flatMap(({ batches }) =>
      batches.map(({ batch, ids }) =>
        work(() => batch.push(ids), 1, false, ids.reduce((bytes, held) => bytes + held.length + 3, 0), [['axisIds', ids.length]]),
      ),
    ),
  ];
  for (const list of ENTRY_LISTS) {
    const writes = content.entries[list];
    if (writes) steps.push({ kind: 'entries', sheet: id, list, writes });
  }
  if (content.filter) steps.push(writeFilter(map, content.filter));
  for (const [first, last] of content.merges) {
    steps.push(work(() => (map.get('merges') as Y.Map<string>).set(first, last), 1, true, 0, [['merges', 1]]));
  }
  for (const [key, formula] of content.names) {
    steps.push(work(() => book.roots.names.set(key, formula), 1, true, key.length + formula.length, [['names', 1]]));
  }
  steps.push(
    work(
      () => {
        const { order } = book.roots;
        const at = after === null ? -1 : order.toArray().indexOf(after);
        order.insert(at < 0 ? order.length : at + 1, [id]);
      },
      1,
      true,
      0,
      [['tabs', 1]],
    ),
  );
  return steps;
}

export function addSheet(context: Context, name: string): Prepared {
  if (!validName(name)) return refused('sheetName');
  const id = newId();
  const content: Content = {
    fields: { name },
    rows: Array.from({ length: SEED_ROWS }, newId),
    cols: Array.from({ length: SEED_COLS }, newId),
    entries: {},
    merges: [],
    names: [],
  };
  return {
    plan: () => roomFor(context, content) ?? { steps: makeSheet(context, id, content, null), sheet: id },
  };
}

/** Everything of the grid of `source`, under new ids. */
function copyOf({ book, views }: Context, source: SheetMirror, id: string, name: string): Content | null {
  const view = views.find(source.id);
  if (!view) return null;
  const { rows, cols } = source;
  const liveIds = (count: number, at: (n: number) => string | undefined) => Array.from({ length: count }, (_, i) => at(i + 1) as string);
  const oldRows = liveIds(rows.count, (n) => rows.at(n));
  const oldCols = liveIds(cols.count, (n) => cols.at(n));
  const newRows = oldRows.map(() => newId());
  const newCols = oldCols.map(() => newId());
  const copy = { sheet: id, rows: newRows, cols: newCols };
  const rowAt = new Map(oldRows.map((old, i) => [old, i]));
  const colAt = new Map(oldCols.map((old, i) => [old, i]));
  const newKey = (key: string): string | null => {
    const [rowId, colId] = key.split(':');
    const row = rowAt.get(rowId);
    const col = colAt.get(colId);
    return row === undefined || col === undefined ? null : `${newRows[row]}:${newCols[col]}`;
  };
  const copied = (value: StoredCell): StoredCell => {
    if (typeof value === 'string') return value.startsWith('=') ? copiedFormula(value, view, copy) : value;
    if (typeof value !== 'object') return value;
    const [rowId, colId] = value.to.split(':');
    // The far corner shrinks as in rule R5; one that is unknown stays unknown.
    const row = view.rowReach(rowId)?.through ?? 0;
    const col = view.colReach(colId)?.through ?? 0;
    return { f: copiedFormula(value.f, view, copy), to: `${newRows[row - 1] ?? rowId}:${newCols[col - 1] ?? colId}` };
  };
  const entries = <V>(values: ReadonlyMap<string, V>, keyFor: (key: string) => string | null, valueFor: (value: V) => unknown) => {
    const out: Write[] = [];
    for (const [key, value] of values) {
      const next = keyFor(key);
      if (next !== null) out.push([next, valueFor(value)]);
    }
    return out;
  };
  const line = (ids: Map<string, number>, fresh: string[]) => (key: string) => {
    const at = ids.get(key);
    return at === undefined ? null : fresh[at];
  };
  const asIs = <V>(value: V) => value;
  const { color, frozenRows, frozenCols } = source.raw;
  const prefix = `${source.id}/`;
  return {
    fields: { name, ...(color === undefined ? {} : { color }), frozenRows, frozenCols },
    filter: copiedFilter(source, newRows, newCols),
    rows: newRows,
    cols: newCols,
    entries: {
      rowProps: entries<AxisProps>(source.rowProps.values, line(rowAt, newRows), asIs),
      colProps: entries<AxisProps>(source.colProps.values, line(colAt, newCols), asIs),
      cells: entries(source.cells.values, newKey, copied),
      cellStyles: entries(source.cellStyles.values, newKey, asIs),
    },
    merges: source
      .merges()
      .areas.map(({ top, left, bottom, right }) => [`${newRows[top - 1]}:${newCols[left - 1]}`, `${newRows[bottom - 1]}:${newCols[right - 1]}`]),
    names: [...book.raw.names]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, formula]) => [`${id}/${key.slice(prefix.length)}`, copiedFormula(formula, view, copy)]),
  };
}

export function duplicateSheet(context: Context, sourceId: string, name: string): Prepared {
  if (!context.book.sheet(sourceId)) return refused('sheet');
  if (!validName(name)) return refused('sheetName');
  const id = newId();
  return {
    plan(): Planned {
      const source = context.book.sheet(sourceId);
      const content = source && copyOf(context, source, id, name);
      if (!content) return refused('sheet');
      // The new ids may be longer than the old ones, so a formula or a key can outgrow its limit.
      for (const [, value] of content.entries.cells ?? []) {
        const reason = cellRefusal(value as StoredCell);
        if (reason) return refused(reason);
      }
      for (const [key, formula] of content.names) {
        if (formula.length > MAX_FORMULA_UTF16) return refused('formulaLength');
        if (new TextEncoder().encode(key).length > MAX_NAME_KEY_BYTES) return refused('names');
      }
      return roomFor(context, content) ?? { steps: makeSheet(context, id, content, sourceId), sheet: id };
    },
  };
}

/** How often an id stands in `order`: each place is a delete when it is taken out. */
const places = (order: Y.Array<string>, id: string): number => order.toArray().filter((held) => held === id).length;

/** Takes every place of an id out of `order`. */
function unlist(order: Y.Array<string>, id: string): void {
  for (let i = order.length - 1; i >= 0; i -= 1) if (order.get(i) === id) order.delete(i, 1);
}

/** Deletes the ids of a batched list, the batches staying (W3). */
function deleteIds(list: Y.Array<unknown>): Step[] {
  const steps: Step[] = [];
  for (const batch of list.toArray()) {
    if (!(batch instanceof Y.Array)) continue;
    steps.push(...deleteIds(batch));
    const held = batch.toArray().filter((item) => typeof item === 'string').length;
    for (let left = held; left > 0; left -= TRANSACTION_ITEMS) {
      const items = Math.min(left, TRANSACTION_ITEMS);
      steps.push(
        work(() => {
          let take = items;
          for (let i = batch.length - 1; i >= 0 && take > 0; i -= 1) {
            if (typeof batch.get(i) !== 'string') continue;
            batch.delete(i, 1);
            take -= 1;
          }
        }, items),
      );
    }
  }
  return steps;
}

export function deleteSheet(context: Context, sheetId: string): Prepared {
  if (!context.book.sheet(sheetId)) return refused('sheet');
  return {
    plan(): Planned {
      const sheet = context.book.sheet(sheetId);
      if (!sheet) return refused('sheet');
      const shown = visible(context);
      if (shown.length === 1 && shown[0] === sheetId) return refused('lastVisibleSheet');
      const { order } = context.book.roots;
      const steps: Step[] = [work(() => unlist(order, sheetId), places(order, sheetId))];
      for (const list of ENTRY_LISTS) {
        const writes: Write[] = [...sheet[list].values.keys()].map((key) => [key, null]);
        steps.push({ kind: 'entries', sheet: sheetId, list, writes });
      }
      for (const list of ID_LISTS) steps.push(...deleteIds(sheet.map.get(list) as Y.Array<unknown>));
      const merges = sheet.map.get('merges') as Y.Map<string>;
      for (const key of merges.keys()) steps.push(work(() => merges.delete(key)));
      if (sheet.map.has('filter')) steps.push(writeFilter(sheet.map, undefined));
      return { steps };
    },
  };
}

/** One action on a sheet that is in the workbook when its turn comes. */
function onSheet(context: Context, sheetId: string, act: (sheet: SheetMirror) => Planned): Prepared {
  if (!context.book.sheet(sheetId)) return refused('sheet');
  return {
    plan() {
      const sheet = context.book.sheet(sheetId);
      return sheet ? act(sheet) : refused('sheet');
    },
  };
}

/** Sets or removes one field of a sheet, when it differs. */
export function setField(sheet: SheetMirror, key: string, value: string | number | undefined): Step[] {
  if (sheet.map.get(key) === value) return [];
  return [work(() => (value === undefined ? sheet.map.delete(key) : sheet.map.set(key, value)), 2)];
}

export function renameSheet(context: Context, sheetId: string, name: string): Prepared {
  if (!validName(name)) return refused('sheetName');
  return onSheet(context, sheetId, (sheet) => ({ steps: setField(sheet, 'name', name) }));
}

export function colorSheet(context: Context, sheetId: string, color: string | null): Prepared {
  if (color !== null && !COLOR.test(color)) return refused('value');
  return onSheet(context, sheetId, (sheet) => ({ steps: setField(sheet, 'color', color ?? undefined) }));
}

export function setSheetState(context: Context, sheetId: string, state: 'visible' | 'hidden'): Prepared {
  if (state !== 'visible' && state !== 'hidden') return refused('value');
  return onSheet(context, sheetId, (sheet) => {
    const shown = visible(context);
    if (state === 'hidden' && shown.length === 1 && shown[0] === sheetId) return refused('lastVisibleSheet');
    return { steps: sheet.raw.state === state ? [] : setField(sheet, 'state', state) };
  });
}

export function moveSheet(context: Context, sheetId: string, to: number): Prepared {
  const { book } = context;
  if (!Number.isInteger(to) || to < 0 || to >= book.raw.order.length) return refused('area');
  return onSheet(context, sheetId, () => {
    const order = book.raw.order;
    if (order[to] === sheetId) return { steps: [] };
    // The id that stands at the wanted place now; `order` may hold ids the workbook does not show.
    const at = order[Math.min(to, order.length - 1)];
    const later = order.indexOf(sheetId) < to;
    return {
      steps: [
        work(() => {
          const list = book.roots.order;
          unlist(list, sheetId);
          const found = list.toArray().indexOf(at);
          list.insert(found < 0 ? list.length : found + (later ? 1 : 0), [sheetId]);
        }, places(book.roots.order, sheetId) + 1),
      ],
    };
  });
}
