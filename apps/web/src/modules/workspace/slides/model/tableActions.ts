// A new table, its rows and columns and its header row. The frame grows and shrinks with them.
import * as Y from 'yjs';
import type { Frame, TableBox, TableCell } from '../deck';
import type { Planned, View } from './actions';
import { elementsOf, frameOf, onTop, shownOn } from './boxActions';
import { Build, EMPTY, newId, type CellSpec } from './build';
import { kindOf, ordered } from './copy';
import { frame as frameRule } from './keyValues';
import { CELL_RULES, type Values } from './keys';
import { LIMIT } from './limits';
import { roomAt } from './order';
import { between } from './positions';
import { readTracks, sharedMap, type Track } from './raw';
import { MAX_LENGTH } from './styleValues';
import { isId, same } from './values';
import { change, setting, type Write } from './writer';

export type Line = 'rows' | 'cols';

export interface Grid {
  /** Of the table among the limits. */
  key: string;
  element: Y.Map<unknown>;
  maps: Record<Line, Y.Map<unknown>>;
  cells: Y.Map<unknown>;
  /** As a reader takes them, in order, the deleted ones too. */
  tracks: Record<Line, Track[]>;
  seen: Frame;
  /** What the screen shows, without the covered cells. */
  shownCells: readonly TableCell[];
}

/** A table that is shown on the page. */
export function gridOf(view: View, page: string, table: string): Grid | null {
  const element = elementsOf(view, page)?.live.find((found) => found.id === table)?.map;
  const shown = shownOn(view, page).get(table);
  if (!element || !shown || kindOf(element) !== 'table') return null;
  const [rows, cols, cells] = ['rows', 'cols', 'cells'].map((key) => sharedMap(element.get(key)));
  if (!rows || !cols || !cells) return null;
  const tracks = { rows: readTracks(rows), cols: readTracks(cols) };
  const { frame: seen, cells: shownCells } = shown as TableBox;
  return { key: `${page}/${table}`, element, maps: { rows, cols }, cells, tracks, seen, shownCells };
}

export const liveOf = (tracks: readonly Track[]) => tracks.filter((track) => !track.deleted);

export interface Stored { key: string; map: Y.Map<unknown> }

/** The stored cells of each crossing, the lowest key first. */
export function crossings(grid: Grid): Map<string, Stored[]> {
  const out = new Map<string, Stored[]>();
  for (const [key, map] of [...grid.cells].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const parts = key.split(':');
    if (parts.length !== 3 || !parts.every(isId) || !(map instanceof Y.Map)) continue;
    const at = `${parts[0]}:${parts[1]}`;
    out.set(at, [...(out.get(at) ?? []), { key, map: map as Y.Map<unknown> }]);
  }
  return out;
}

/** How a crossing looks, as a reader takes it (R7): no text and no merge. */
function formatOf(cells: readonly Stored[]): Values {
  return Object.fromEntries(
    Object.entries(CELL_RULES).flatMap(([key, rule]) => {
      const held = cells.find((cell) => rule(cell.map.get(key)) !== null);
      return held ? [[key, structuredClone(held.map.get(key))]] : [];
    }),
  );
}

/** A row or column of a table that has none to take a size from, PowerPoint's usual ones. */
const SIZE: Record<Line, number> = { rows: 370_840, cols: 914_400 };

/** Google's grey for table lines, #9e9e9e wherever the theme's text colour is black or white. */
const EDGE = { type: 'solid', color: { c: 'tx1', mod: 0, off: 62_000 }, width: 12_700 };
/** Without lines a new table would not be seen. */
const NEW_CELL: Values = { borderTop: EDGE, borderRight: EDGE, borderBottom: EDGE, borderLeft: EDGE };

const sizeWithin = (value: number) => Math.min(MAX_LENGTH, Math.max(1, value));
const counted = (value: number) => Number.isInteger(value) && value > 0;
const sum = (sizes: readonly number[]) => sizes.reduce((total, size) => total + size, 0);

/**
 * The frame of the table, as wide as its columns or as high as its rows. Where lines are `taken`
 * away it counts nothing, as the rest of that.
 */
function framed(grid: Grid, line: Line, total: number, taken = false): Write[] {
  const [x, y, w, h] = frameRule(grid.element.get('frame')) ?? grid.seen;
  const next = frameOf(line === 'cols' ? [x, y, total, h] : [x, y, w, total]);
  // One that takes its place from its layout goes on to, while it is as large.
  if (!next || same(next, [x, y, w, h])) return [];
  const run = () => grid.element.set('frame', next);
  return [taken ? { ...setting(run, next), sets: 0 } : setting(run, next)];
}

export function planAddTable(view: View, page: string, rows: number, cols: number, at: Frame): Planned<string | null> {
  const frame = frameOf(at);
  if (!frame || !counted(rows) || !counted(cols)) return null;
  if (rows > LIMIT.tracks || cols > LIMIT.tracks) return { refused: 'table' };
  const [x, y, w, h] = frame;
  const tracks = (total: number, count: number): [string, Values][] => {
    const each = sizeWithin(Math.floor(total / count));
    return between(null, null, count, view.random)!.map((pos, at) => [
      newId(),
      { pos, size: at === count - 1 ? sizeWithin(total - each * (count - 1)) : each },
    ]);
  };
  const table = { rows: tracks(h, rows), cols: tracks(w, cols), cells: [] as [string, CellSpec][] };
  for (const [row] of table.rows) {
    for (const [col] of table.cols) table.cells.push([`${row}:${col}:${newId()}`, { values: structuredClone(NEW_CELL), body: [EMPTY] }]);
  }
  const total = (list: [string, Values][]) => sum(list.map(([, held]) => held.size as number));
  const id = newId();
  const values = { kind: 'table', frame: frameOf([x, y, total(table.cols), total(table.rows)]) };
  return onTop<string | null>(view, page, id, [id], [{ values, table }]);
}

export function planInsert(view: View, page: string, table: string, line: Line, before: string | null, count: number): Planned<string[]> {
  const grid = gridOf(view, page, table);
  if (!grid || !counted(count)) return null;
  const live = liveOf(grid.tracks[line]);
  const index = before === null ? live.length : live.findIndex((track) => track.id === before);
  if (index < 0) return null;
  // Before any of them is built.
  if (count > LIMIT.tracks) return { refused: 'table' };
  const all = ordered(grid.maps[line]);
  const room = roomAt(all, before === null ? all.length : all.findIndex((track) => track.id === before), count, view.random);
  if (!room) return null;
  // The new ones are as large as this one, and look like it.
  const beside = live[index - 1] ?? live[index];
  const size = beside?.size ?? SIZE[line];
  const stored = crossings(grid);
  const other = liveOf(grid.tracks[line === 'rows' ? 'cols' : 'rows']);

  const build = new Build();
  const ids = room.made.map(newId);
  const made = ids.map((id, at) => build.track(grid.maps[line], id, { pos: room.made[at], size, deleted: true }));
  const at = (id: string, crossed: string) => (line === 'rows' ? `${id}:${crossed}` : `${crossed}:${id}`);
  // A cell for every crossing with a row or column that is there (W6).
  for (const id of ids) {
    for (const crossed of other) {
      const format = beside ? formatOf(stored.get(at(beside.id, crossed.id)) ?? []) : {};
      build.cell(grid.cells, `${at(id, crossed.id)}:${newId()}`, format);
    }
  }
  const cells = count * other.length;
  const lines = line === 'rows' ? { rows: count, storedRows: count } : { cols: count, storedCols: count };
  return {
    result: ids,
    writes: [
      ...build.writes,
      ...room.shifts,
      ...made.map((track) => change(() => track.delete('deleted'))),
      ...framed(grid, line, sum(live.map((track) => track.size)) + count * size),
    ],
    adds: { cells, blocks: build.blocks, bytes: build.bytes, tables: new Map([[grid.key, { ...lines, cells }]]) },
  };
}

/**
 * The last row or column of a table is not deleted: a table without one shows nothing, and the
 * caller removes the table with `remove` instead.
 */
export function planDelete(view: View, page: string, table: string, line: Line, ids: readonly string[]): Planned<undefined> {
  const grid = gridOf(view, page, table);
  if (!grid) return null;
  const live = liveOf(grid.tracks[line]);
  const gone = live.filter((track) => ids.includes(track.id));
  if (gone.length === 0 || gone.length === live.length) return null;
  const rest = live.filter((track) => !gone.includes(track));
  return {
    result: undefined,
    writes: [
      ...gone.map(({ id }) => change(() => (grid.maps[line].get(id) as Y.Map<unknown>).set('deleted', true))),
      ...framed(grid, line, sum(rest.map((track) => track.size)), true),
    ],
    adds: { tables: new Map([[grid.key, { [line]: -gone.length }]]) },
  };
}

export function planSize(view: View, page: string, table: string, line: Line, id: string, value: number): Planned<undefined> {
  const grid = gridOf(view, page, table);
  const live = grid ? liveOf(grid.tracks[line]) : [];
  const track = live.find((found) => found.id === id);
  if (!grid || !track || !Number.isFinite(value)) return null;
  const size = sizeWithin(Math.round(value));
  if (size === track.size) return null;
  return {
    result: undefined,
    writes: [
      setting(() => (grid.maps[line].get(id) as Y.Map<unknown>).set('size', size), size),
      ...framed(grid, line, sum(live.map((found) => (found === track ? size : found.size)))),
    ],
  };
}

export function planSetHeaderRow(view: View, page: string, table: string, on: boolean): Planned<undefined> {
  const element = gridOf(view, page, table)?.element;
  if (!element || (element.get('headerRow') === true) === on) return null;
  const write = on ? setting(() => element.set('headerRow', true), on) : change(() => element.delete('headerRow'));
  return { result: undefined, writes: [write] };
}
