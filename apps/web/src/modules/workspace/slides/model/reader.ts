// The deck as it is read: pages resolved when they are asked for, kept until something they are made
// from changes, and a notice of which of them may look different after each change.
import * as Y from 'yjs';
import type { Page, Paragraph, SlideElement } from '../deck';
import { colorMapper } from './color';
import type { BodyPlace, DeckChange, DeckReading, LayoutEntry, SlideEntry } from './deckModel';
import { FALLBACK_COLORS, FALLBACK_FONTS, NOTES_SIZE, TRANSITION_MS } from './defaults';
import { Mirror } from './mirror';
import { inOrder, type RawElement, type RawPage } from './raw';
import { levelsOf, resolveElement, resolveFill, type Lookups, type Scene } from './resolve';
import { makeRules, resolveParagraphs, type Theme } from './text';
import { buildTree, counterparts, type Chain, type Tree } from './tree';
import { same } from './values';

interface Made { inputs: readonly unknown[]; lookups: Lookups; out: SlideElement }

/** What is kept of a page that was asked for. */
interface Shown {
  page: Page | null;
  notes: readonly Paragraph[] | null;
  pageStale: boolean;
  notesStale: boolean;
  theme: Theme | null;
  elements: Map<string, Made>;
  lookups: Lookups;
  noteLookups: Lookups;
  /** Everything it was made from, to tell by identity whether it may look different now. */
  seen: readonly unknown[];
}

const noLookups = (): Lookups => ({ images: new Map(), slides: new Map() });

const identical = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((value, at) => value === b[at]);

export function createDeckReader(doc: Y.Doc, options: { textOrigin: unknown }): DeckReading {
  const mirror = new Mirror(doc);
  let size = mirror.size;
  let tree: Tree | null = null;
  const order = () => (tree ??= buildTree(mirror.pages));
  const shown = new Map<string, Shown>();
  const sorted = new WeakMap<RawPage, RawElement[]>();
  const listeners = new Set<(change: DeckChange) => void>();
  const queue: DeckChange[] = [];

  const drawing = (page: RawPage | null): RawElement[] => {
    if (!page) return [];
    let found = sorted.get(page);
    if (!found) sorted.set(page, (found = [...page.elements.values()].sort(inOrder)));
    return found;
  };

  const live = (id: string) => {
    const page = mirror.pages.get(id);
    return page?.type === 'slide' && !page.deleted;
  };
  const find = (id: string) => {
    const page = mirror.pages.get(id);
    return page && !page.deleted ? page : null;
  };

  const listed = (): [SlideEntry[], LayoutEntry[]] => {
    const { slides, layouts, chain } = order();
    return [
      slides.map((slide) => {
        const page = mirror.pages.get(slide.id) as RawPage;
        return { id: page.id, name: page.name, hidden: page.hidden, layout: chain(page).layout?.id ?? null };
      }),
      layouts.map(({ page, master }) => ({ id: page.id, name: page.name, master: master.id })),
    ];
  };
  let lists = listed();

  const themeOf = ({ slide, layout, master }: Chain): Theme => ({
    palette: {
      colors: master?.colors ?? FALLBACK_COLORS,
      map: colorMapper([slide?.colorMap ?? null, layout?.colorMap ?? null, master?.colorMap ?? null]),
    },
    fonts: master?.fonts ?? FALLBACK_FONTS,
    titleStyle: master?.titleStyle ?? null,
    bodyStyle: master?.bodyStyle ?? null,
    otherStyle: master?.otherStyle ?? null,
  });

  /** Notes take no colour map of a page, only the standard one (R6). */
  const notesTheme = (chain: Chain): Theme => {
    const theme = themeOf(chain);
    return { ...theme, palette: { colors: theme.palette.colors, map: colorMapper([]) } };
  };

  const snapshot = (id: string, entry: Shown): unknown[] => {
    const page = find(id);
    if (!page) return [];
    const { slide, layout, master } = order().chain(page);
    const looked = [entry.lookups, entry.noteLookups].flatMap(({ images, slides }) => [
      ...[...images.keys()].map((image) => mirror.images.get(image)),
      ...[...slides.keys()].map(live),
    ]);
    return [slide, layout, master, order().numbers.get(id), mirror.size, ...looked];
  };

  const entryOf = (id: string): Shown => {
    let entry = shown.get(id);
    if (!entry) {
      entry = {
        page: null, notes: null, pageStale: true, notesStale: true, theme: null,
        elements: new Map(), lookups: noLookups(), noteLookups: noLookups(), seen: [],
      };
      shown.set(id, entry);
      entry.seen = snapshot(id, entry);
    }
    return entry;
  };

  const holds = ({ images, slides }: Lookups) =>
    [...images].every(([id, found]) => mirror.images.get(id) === found) && [...slides].every(([id, found]) => live(id) === found);

  /** The counterparts of an element of `page`, which is on the lowest level of `chain`. */
  const above = (element: RawElement, page: RawPage, { layout, master }: Chain) =>
    page.type === 'master' ? [] : counterparts(element, page.type === 'slide' ? drawing(layout) : [], drawing(master));

  const resolvePage = (raw: RawPage, entry: Shown): Page => {
    const chain = order().chain(raw);
    const next = themeOf(chain);
    const theme = same(next, entry.theme) ? (entry.theme as Theme) : (entry.theme = next);
    const lookups = noLookups();
    const scene: Scene = { theme, size: mirror.size, mirror, live, lookups };
    const { slide, layout, master } = chain;
    const layers = [
      slide?.hideParent || layout?.hideParent ? null : master,
      slide?.hideParent ? null : layout,
      slide,
    ];
    if (raw.type === 'master') layers[0] = master;
    const made = new Map<string, Made>();
    const elements: SlideElement[] = [];
    for (const source of layers) {
      if (!source) continue;
      const own = source.id === raw.id;
      const all = drawing(source);
      const groups = new Map<string, number>();
      for (const { group, deleted } of all) if (group !== null && !deleted) groups.set(group, (groups.get(group) ?? 0) + 1);
      for (const element of all) {
        // The placeholders of a parent are never drawn (R3).
        if (element.deleted || (!own && element.ph)) continue;
        const from = own ? raw.type : source.type;
        const kin = own ? above(element, source, chain) : [];
        const grouped = element.group !== null && (groups.get(element.group) as number) > 1;
        const inputs = [element, theme, mirror.size, grouped, ...kin];
        const key = `${from}:${element.id}`;
        let found = entry.elements.get(key);
        if (!found || !identical(found.inputs, inputs) || !holds(found.lookups)) {
          const looked = noLookups();
          found = { inputs, lookups: looked, out: resolveElement(element, kin, from, grouped, { ...scene, lookups: looked }) };
        }
        made.set(key, found);
        elements.push(found.out);
        for (const [id, picture] of found.lookups.images) lookups.images.set(id, picture);
        for (const [id, alive] of found.lookups.slides) lookups.slides.set(id, alive);
      }
    }
    entry.elements = made;
    const bg = slide?.bg ?? layout?.bg ?? master?.bg ?? { type: 'solid', color: { c: 'bg1' } };
    const background = resolveFill(bg, scene);
    entry.lookups = lookups;
    const before = entry.page;
    const page: Page = {
      id: raw.id,
      type: raw.type,
      name: raw.name,
      size: mirror.size,
      number: raw.type === 'slide' ? (order().numbers.get(raw.id) ?? null) : null,
      background,
      elements: before && identical(before.elements, elements) ? before.elements : elements,
      hidden: raw.hidden,
      transition: { type: raw.transition?.type ?? 'none', ms: raw.transition?.ms ?? TRANSITION_MS },
    };
    // The same object while nothing in it differs.
    if (before && before.elements === page.elements && same({ ...before, elements: null }, { ...page, elements: null })) return before;
    return page;
  };

  const resolveNotes = (raw: RawPage, entry: Shown): readonly Paragraph[] => {
    const theme = notesTheme(order().chain(raw));
    const lookups = noLookups();
    const next = resolveParagraphs(mirror.read(raw.notes), makeRules([], theme, NOTES_SIZE), theme, (value) => {
      if (!value || 'href' in value) return value;
      lookups.slides.set(value.page, live(value.page));
      return live(value.page) ? value : null;
    });
    entry.noteLookups = lookups;
    return same(next, entry.notes) ? (entry.notes as readonly Paragraph[]) : next;
  };

  const body = (place: BodyPlace): Y.XmlFragment | null => {
    const page = find(place.page);
    if (!page) return null;
    if ('notes' in place) return page.notes;
    const element = page.elements.get(place.element);
    if (!element || element.deleted) return null;
    if (element.kind !== 'table') return place.cell === undefined ? element.body : null;
    const cell = element.cells.find((found) => found.key === place.cell);
    const alive = (lines: RawElement['rows'], id: string) => lines.some((line) => line.id === id && !line.deleted);
    return cell && alive(element.rows, cell.row) && alive(element.cols, cell.col) ? cell.body : null;
  };

  const follow = (transaction: Y.Transaction) => {
    const applied = mirror.apply(transaction.changed as ReadonlyMap<unknown, Set<string | null>>);
    if (!applied.any && applied.notes.size === 0) return;
    let list = size !== mirror.size;
    size = mirror.size;
    if (applied.tree) {
      tree = null;
      const next = listed();
      if (!same(next, lists)) {
        lists = next;
        list = true;
      }
    }
    const pages = new Set<string>();
    for (const [id, entry] of shown) {
      const seen = snapshot(id, entry);
      if (!identical(seen, entry.seen)) entry.pageStale = entry.notesStale = true;
      else if (applied.notes.has(id)) entry.notesStale = true;
      else continue;
      entry.seen = seen;
      pages.add(id);
    }
    if (list || pages.size > 0) queue.push({ list, pages, mine: transaction.local || transaction.origin === options.textOrigin });
  };
  // Listeners run after Yjs is done, so that one may write to the document. One that throws takes
  // nothing from the others; its error comes out when all have heard everything.
  let telling = false;
  const tell = () => {
    if (telling) return;
    telling = true;
    const errors: unknown[] = [];
    for (let change = queue.shift(); change; change = queue.shift()) {
      for (const listener of listeners) {
        try {
          listener(change);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    telling = false;
    if (errors.length > 0) throw errors[0];
  };
  const destroy = () => {
    doc.off('afterTransaction', follow);
    doc.off('afterAllTransactions', tell);
    doc.off('destroy', destroy);
    listeners.clear();
    shown.clear();
  };
  doc.on('afterTransaction', follow);
  doc.on('afterAllTransactions', tell);
  doc.on('destroy', destroy);

  return {
    get size() {
      return mirror.size;
    },
    slides: () => lists[0],
    layouts: () => lists[1],
    page(id) {
      const raw = find(id);
      const entry = entryOf(id);
      if (!raw) return null;
      if (entry.pageStale || !entry.page) {
        entry.page = resolvePage(raw, entry);
        entry.pageStale = false;
        entry.seen = snapshot(id, entry);
      }
      return entry.page;
    },
    notes(id) {
      const raw = find(id);
      const entry = entryOf(id);
      if (raw?.type !== 'slide') return [];
      if (entry.notesStale || !entry.notes) {
        entry.notes = resolveNotes(raw, entry);
        entry.notesStale = false;
        entry.seen = snapshot(id, entry);
      }
      return entry.notes;
    },
    body,
    theme(id) {
      const raw = find(id);
      if (!raw) return null;
      const chain = order().chain(raw);
      const { palette, fonts } = themeOf(chain);
      return chain.master && { master: chain.master.id, name: chain.master.name, palette, fonts };
    },
    textRules(place) {
      if (!body(place)) return null;
      const page = find(place.page) as RawPage;
      const chain = order().chain(page);
      if ('notes' in place) return makeRules([], notesTheme(chain), NOTES_SIZE);
      const theme = themeOf(chain);
      const element = page.elements.get(place.element) as RawElement;
      return makeRules(levelsOf(element, above(element, page, chain), theme), theme);
    },
    outline(page, id) {
      const raw = find(page);
      const element = raw?.elements.get(id);
      if (!raw || !element) return null;
      return [element, ...above(element, raw, order().chain(raw))].find((other) => other.stroke !== null)?.stroke ?? null;
    },
    subscribe(run) {
      listeners.add(run);
      return () => void listeners.delete(run);
    },
    destroy,
  };
}
