// The room under each limit of the document (behaviour of `noteSynced`): until the next count, all
// actions together take at most half of what was left, so two people who are offline both fit.
import * as Y from 'yjs';
import type { Limited } from './actions';
import { sharedMap } from './raw';
import type { Adds } from './writer';

export const MAX = { slides: 500, pages: 2000, elements: 20_000, cells: 40_000, images: 2000, blocks: 300_000, bytes: 16 * 1024 * 1024 } as const;
type Total = keyof typeof MAX;
const TOTALS = Object.keys(MAX) as Total[];
/** The limits of one page, table or body. */
export const LIMIT = { onPage: 500, tracks: 75, paragraphs: 1000, units: 32_767 } as const;

export function blocksOf(doc: Y.Doc): number {
  let blocks = 0;
  for (const structs of doc.store.clients.values()) blocks += structs.length;
  return blocks;
}

const share = (room: number): number => (room > 0 ? Math.max(1, Math.floor(room / 2)) : 0);

export const things = (value: unknown): Y.Map<unknown>[] =>
  [...(sharedMap(value)?.values() ?? [])].filter((map): map is Y.Map<unknown> => map instanceof Y.Map);
export const live = (maps: readonly Y.Map<unknown>[]) => maps.filter((map) => map.get('deleted') !== true).length;

function count(doc: Y.Doc) {
  const totals: Record<Total, number> = { slides: 0, pages: 0, elements: 0, cells: 0, images: doc.getMap('images').size, blocks: 0, bytes: 0 };
  const onPage = new Map<string, number>();
  for (const [id, page] of doc.getMap('pages')) {
    if (!(page instanceof Y.Map)) continue;
    totals.pages += 1;
    if (page.get('type') === 'slide' && page.get('deleted') !== true) totals.slides += 1;
    const elements = things(page.get('elements'));
    totals.elements += elements.length;
    for (const element of elements) totals.cells += sharedMap(element.get('cells'))?.size ?? 0;
    onPage.set(id, live(elements));
  }
  totals.blocks = blocksOf(doc);
  totals.bytes = Y.encodeStateAsUpdate(doc).length;
  return { totals, onPage };
}

/** What an action took of the counts that deleting, and so undo, gives back. */
interface Taken { slides: number; onPage: ReadonlyMap<string, number> }

export function createLimits(doc: () => Y.Doc) {
  let counted: ReturnType<typeof count> | null = null;
  let used: Partial<Record<Total, number>> = {};
  let usedOnPage = new Map<string, number>();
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
  const give = ({ slides, onPage }: Taken, sign: 1 | -1) => {
    used.slides = (used.slides ?? 0) + sign * slides;
    for (const [page, n] of onPage) usedOnPage.set(page, (usedOnPage.get(page) ?? 0) + sign * n);
  };

  return {
    noteSynced() {
      counted = count(doc());
      used = {};
      usedOnPage = new Map();
    },
    refused(adds: Adds = {}): Limited | null {
      // Counted before anything is written, also for an action that only takes away.
      base();
      for (const key of adds.onPage?.keys() ?? []) onPage(key);
      for (const key of TOTALS) {
        const more = adds[key] ?? 0;
        if (more > 0 && (used[key] ?? 0) + more > share(MAX[key] - base().totals[key])) return key;
      }
      for (const [page, more] of adds.onPage ?? []) {
        if (more > 0 && (usedOnPage.get(page) ?? 0) + more > share(LIMIT.onPage - onPage(page))) return 'pageElements';
      }
      return null;
    },
    spend(action: number, adds: Adds = {}) {
      for (const key of TOTALS) if (key !== 'slides') used[key] = (used[key] ?? 0) + (adds[key] ?? 0);
      const part = { slides: adds.slides ?? 0, onPage: adds.onPage ?? new Map() };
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
