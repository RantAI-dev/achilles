// A new table, its rows and columns and its header row. The frame grows and shrinks with them.
import type * as Y from 'yjs';
import type { Frame } from '../deck';
import type { Planned, View } from './actions';
import { elementsOf, frameOf, onTop, shownOn } from './boxActions';
import { Build, EMPTY, newId, type CellSpec } from './build';
import { kindOf, ordered } from './copy';
import { frame as frameRule } from './keyValues';
import type { Values } from './keys';
import { LIMIT } from './limits';
import { roomAt } from './order';
import { between } from './positions';
import { readTracks, sharedMap, type Track } from './raw';
import { MAX_LENGTH } from './styleValues';
import { same } from './values';
import { change, type Write } from './writer';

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
}

/** A table that is shown on the page. */
export function gridOf(view: View, page: string, table: string): Grid | null {
  const element = elementsOf(view, page)?.live.find((found) => found.id === table)?.map;
  const shown = shownOn(view, page).get(table);
  if (!element || !shown || kindOf(element) !== 'table') return null;
  const [rows, cols, cells] = ['rows', 'cols', 'cells'].map((key) => sharedMap(element.get(key)));
  if (!rows || !cols || !cells) return null;
  const tracks = { rows: readTracks(rows), cols: readTracks(cols) };
  return { key: `${page}/${table}`, element, maps: { rows, cols }, cells, tracks, seen: shown.frame };
}

export const liveOf = (tracks: readonly Track[]) => tracks.filter((track) => !track.deleted);

/** A row or column of a table that has none to take a size from, PowerPoint's usual ones. */
const SIZE: Record<Line, number> = { rows: 370_840, cols: 914_400 };

/** Google's grey for table lines, #9e9e9e wherever the theme's text colour is black or white. */
const EDGE = { type: 'solid', color: { c: 'tx1', mod: 0, off: 62_000 }, width: 12_700 };
/** Without lines a new table would not be seen. */
const NEW_CELL: Values = { borderTop: EDGE, borderRight: EDGE, borderBottom: EDGE, borderLeft: EDGE };

const sizeWithin = (value: number) => Math.min(MAX_LENGTH, Math.max(1, value));
const counted = (value: number) => Number.isInteger(value) && value > 0;
const sum = (sizes: readonly number[]) => sizes.reduce((total, size) => total + size, 0);

/** The frame of the table, as wide as its columns or as high as its rows. */
function framed(grid: Grid, line: Line, total: number): Write[] {
  const [x, y, w, h] = frameRule(grid.element.get('frame')) ?? grid.seen;
  const next = frameOf(line === 'cols' ? [x, y, total, h] : [x, y, w, total]);
  // One that takes its place from its layout goes on to, while it is as large.
  if (!next || same(next, [x, y, w, h])) return [];
  return [change(() => grid.element.set('frame', next), next)];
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
  const size = (live[index - 1] ?? live[index])?.size ?? SIZE[line];
  const other = liveOf(grid.tracks[line === 'rows' ? 'cols' : 'rows']);

  const build = new Build();
  const ids = room.made.map(newId);
  const made = ids.map((id, at) => build.track(grid.maps[line], id, { pos: room.made[at], size, deleted: true }));
  // A cell for every crossing with a row or column that is there (W6).
  for (const id of ids) {
    for (const crossed of other) build.cell(grid.cells, `${line === 'rows' ? `${id}:${crossed.id}` : `${crossed.id}:${id}`}:${newId()}`);
  }
  const cells = count * other.length;
  const stored = line === 'rows' ? { rows: count, storedRows: count } : { cols: count, storedCols: count };
  return {
    result: ids,
    writes: [
      ...build.writes,
      ...room.shifts,
      ...made.map((track) => change(() => track.delete('deleted'))),
      ...framed(grid, line, sum(live.map((track) => track.size)) + count * size),
    ],
    adds: { cells, blocks: build.blocks, bytes: build.bytes, tables: new Map([[grid.key, { ...stored, cells }]]) },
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
      ...framed(grid, line, sum(rest.map((track) => track.size))),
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
      change(() => (grid.maps[line].get(id) as Y.Map<unknown>).set('size', size), size),
      ...framed(grid, line, sum(live.map((found) => (found === track ? size : found.size)))),
    ],
  };
}

export function planSetHeaderRow(view: View, page: string, table: string, on: boolean): Planned<undefined> {
  const element = gridOf(view, page, table)?.element;
  if (!element || (element.get('headerRow') === true) === on) return null;
  return { result: undefined, writes: [change(() => (on ? element.set('headerRow', true) : element.delete('headerRow')))] };
}
