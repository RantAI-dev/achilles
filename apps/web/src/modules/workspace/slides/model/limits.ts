// The room under each limit of the document (behaviour of `noteSynced`): until the next count, all
// actions together take at most half of what was left, so two people who are offline both fit.
import * as Y from 'yjs';
import type { Limited } from './actions';
import { sharedMap } from './raw';
import type { Adds, TableAdds } from './writer';

export const MAX = { slides: 500, pages: 2000, elements: 20_000, cells: 40_000, images: 2000, blocks: 300_000, bytes: 16 * 1024 * 1024 } as const;
type Total = keyof typeof MAX;
const TOTALS = Object.keys(MAX) as Total[];
/** The limits of one page, table or body. */
export const LIMIT = { onPage: 500, tracks: 75, storedTracks: 300, tableCells: 10_000, paragraphs: 1000, units: 32_767 } as const;

type TableCount = Required<TableAdds>;
const TABLE_MAX: TableCount = {
  rows: LIMIT.tracks, cols: LIMIT.tracks, storedRows: LIMIT.storedTracks, storedCols: LIMIT.storedTracks, cells: LIMIT.tableCells,
};
const TABLE_KEYS = Object.keys(TABLE_MAX) as (keyof TableCount)[];
const NONE: TableCount = { rows: 0, cols: 0, storedRows: 0, storedCols: 0, cells: 0 };

export function blocksOf(doc: Y.Doc): number {
  let blocks = 0;
  for (const structs of doc.store.clients.values()) blocks += structs.length;
  return blocks;
}

const share = (room: number): number => (room > 0 ? Math.max(1, Math.floor(room / 2)) : 0);

export const things = (value: unknown): Y.Map<unknown>[] =>
  [...(sharedMap(value)?.values() ?? [])].filter((map): map is Y.Map<unknown> => map instanceof Y.Map);
export const live = (maps: readonly Y.Map<unknown>[]) => maps.filter((map) => map.get('deleted') !== true).length;

function countTable(table: Y.Map<unknown> | null): TableCount {
  const [rows, cols] = [things(table?.get('rows')), things(table?.get('cols'))];
  const cells = sharedMap(table?.get('cells'))?.size ?? 0;
  return { rows: live(rows), cols: live(cols), storedRows: rows.length, storedCols: cols.length, cells };
}

function count(doc: Y.Doc) {
  const totals: Record<Total, number> = { slides: 0, pages: 0, elements: 0, cells: 0, images: doc.getMap('images').size, blocks: 0, bytes: 0 };
  const onPage = new Map<string, number>();
  // Now and not at first use: an undo between would give the same room twice.
  const tables = new Map<string, TableCount>();
  for (const [id, page] of doc.getMap('pages')) {
    if (!(page instanceof Y.Map)) continue;
    totals.pages += 1;
    if (page.get('type') === 'slide' && page.get('deleted') !== true) totals.slides += 1;
    const elements = things(page.get('elements'));
    totals.elements += elements.length;
    for (const element of elements) totals.cells += sharedMap(element.get('cells'))?.size ?? 0;
    for (const [key, element] of sharedMap(page.get('elements')) ?? []) {
      if (element instanceof Y.Map && element.get('kind') === 'table') tables.set(`${id}/${key}`, countTable(element));
    }
    onPage.set(id, live(elements));
  }
  totals.blocks = blocksOf(doc);
  totals.bytes = Y.encodeStateAsUpdate(doc).length;
  return { totals, onPage, tables };
}

/** What an action took of the counts that deleting, and so undo, gives back. */
interface Taken { slides: number; onPage: ReadonlyMap<string, number>; tables: ReadonlyMap<string, TableAdds> }

export function createLimits(doc: () => Y.Doc) {
  let counted: ReturnType<typeof count> | null = null;
  let used: Partial<Record<Total, number>> = {};
  let usedOnPage = new Map<string, number>();
  let usedInTable = new Map<string, TableCount>();
  const taken = new Map<number, Taken>();
  const base = () => (counted ??= count(doc()));
  const onPage = (page: string): number => {
    let found = base().onPage.get(page);
    if (found === undefined) {
      const map = sharedMap(doc().getMap('pages').get(page));
      base().onPage.set(page, (found = live(things(map?.get('elements')))));
    }
    return found;
  };
  const inTable = (key: string): TableCount => {
    let found = base().tables.get(key);
    // One made since the count.
    if (!found) {
      const [page, id] = key.split('/');
      const elements = sharedMap(sharedMap(doc().getMap('pages').get(page))?.get('elements'));
      base().tables.set(key, (found = countTable(sharedMap(elements?.get(id)))));
    }
    return found;
  };
  const useTable = (key: string, adds: TableAdds, sign: 1 | -1) => {
    const now = { ...(usedInTable.get(key) ?? NONE) };
    for (const part of TABLE_KEYS) now[part] += sign * (adds[part] ?? 0);
    usedInTable.set(key, now);
  };
  const give = ({ slides, onPage, tables }: Taken, sign: 1 | -1) => {
    used.slides = (used.slides ?? 0) + sign * slides;
    for (const [page, n] of onPage) usedOnPage.set(page, (usedOnPage.get(page) ?? 0) + sign * n);
    for (const [key, adds] of tables) useTable(key, adds, sign);
  };

  return {
    noteSynced() {
      counted = count(doc());
      used = {};
      usedOnPage = new Map();
      usedInTable = new Map();
    },
    refused(adds: Adds = {}): Limited | null {
      // Counted before anything is written, also for an action that only takes away.
      base();
      for (const key of adds.onPage?.keys() ?? []) onPage(key);
      for (const key of adds.tables?.keys() ?? []) inTable(key);
      for (const key of TOTALS) {
        const more = adds[key] ?? 0;
        if (more > 0 && (used[key] ?? 0) + more > share(MAX[key] - base().totals[key])) return key;
      }
      for (const [page, more] of adds.onPage ?? []) {
        if (more > 0 && (usedOnPage.get(page) ?? 0) + more > share(LIMIT.onPage - onPage(page))) return 'pageElements';
      }
      for (const [table, more] of adds.tables ?? []) {
        const full = TABLE_KEYS.some((part) => {
          const add = more[part] ?? 0;
          return add > 0 && (usedInTable.get(table)?.[part] ?? 0) + add > share(TABLE_MAX[part] - inTable(table)[part]);
        });
        if (full) return 'table';
      }
      return null;
    },
    spend(action: number, adds: Adds = {}) {
      for (const key of TOTALS) if (key !== 'slides') used[key] = (used[key] ?? 0) + (adds[key] ?? 0);
      // What deleting gives back, and so undo: live rows and columns. Stored ones and cells stay.
      const back = new Map<string, TableAdds>();
      for (const [key, { rows, cols, storedRows, storedCols, cells }] of adds.tables ?? []) {
        useTable(key, { storedRows, storedCols, cells }, 1);
        back.set(key, { rows, cols });
      }
      const part = { slides: adds.slides ?? 0, onPage: adds.onPage ?? new Map(), tables: back };
      give(part, 1);
      taken.set(action, part);
    },
    /** Undo (`-1`) or redo (`1`) of an action. */
    replayed(action: number, sign: 1 | -1) {
      const part = taken.get(action);
      if (part) give(part, sign);
    },
  };
}
