// Undo and redo are not held to half of the room, but no update may raise a count past its limit
// (docs/slides.md). Whether one would is found before anything is written, for a write that is taken
// back afterwards is sent all the same.
import * as Y from 'yjs';
import type { Limited } from './actions';
import { blocksOf, LIMIT, live, MAX, things } from './limits';
import { sharedMap } from './raw';
import { bodyUnits } from './text';
import { sizeOf } from './writer';

export type StackItem = Y.UndoManager['undoStack'][number];

/** The structs of `doc` that a set of deletions names, with how much of each it names. */
function each(doc: Y.Doc, set: StackItem['deletions'], run: (item: Y.Item, length: number) => void): void {
  for (const [client, ranges] of set.clients) {
    const structs = doc.store.clients.get(client) ?? [];
    for (const { clock, len } of ranges) {
      for (let at = structs.length > 0 ? Y.findIndexSS(structs, clock) : 0; at < structs.length && structs[at].id.clock < clock + len; at++) {
        const struct = structs[at];
        if (struct instanceof Y.Item) run(struct, Math.min(struct.id.clock + struct.length, clock + len) - Math.max(struct.id.clock, clock));
      }
    }
  }
}

/** The body an item is in, if it is in one. */
function bodyAround(item: Y.Item): Y.XmlFragment | null {
  let type = item.parent as Y.AbstractType<unknown>;
  while (type._item) {
    if (type._item.parentSub === 'body' || type._item.parentSub === 'notes') return type as unknown as Y.XmlFragment;
    type = type._item.parent as Y.AbstractType<unknown>;
  }
  return null;
}

const slidesOf = (pages: Y.Map<unknown>) => live(things(pages).filter((page) => page.get('type') === 'slide'));

/** What is there of a Map of things that are deleted by a flag, and how many may be. */
function liveIn(container: Y.Map<unknown>): [held: number, max: number, name: Limited] {
  const key = container._item?.parentSub ?? null;
  if (key === null) return [slidesOf(container), MAX.slides, 'slides'];
  return [live(things(container)), key === 'elements' ? LIMIT.onPage : LIMIT.tracks, key === 'elements' ? 'pageElements' : 'table'];
}

/** Restored content is a copy, so this is about what it adds to the document. */
const weight = (item: Y.Item, length: number): number => {
  const { content } = item;
  if (content instanceof Y.ContentAny) return sizeOf(content.arr);
  if (content instanceof Y.ContentFormat) return sizeOf(content.value);
  return 32 + 3 * length;
};

/**
 * A cheap bound: what is there plus all that the items can bring back. `null` when that passes no
 * limit; else whether the size of the whole document is among those it passes.
 */
function near(doc: Y.Doc, items: readonly StackItem[], size: number): { whole: boolean } | null {
  const bodies = new Map<Y.XmlFragment, { paragraphs: number; units: number }>();
  const flags = new Map<Y.Map<unknown>, number>();
  let restored = 0;
  let structs = 0;
  const flag = (item: Y.Item) => {
    if (item.parentSub !== 'deleted') return;
    const container = (item.parent as Y.Map<unknown>)._item?.parent;
    if (container instanceof Y.Map) flags.set(container, (flags.get(container) ?? 0) + 1);
  };
  for (const { insertions, deletions } of items) {
    each(doc, insertions, (item) => {
      structs += 1;
      flag(item);
    });
    each(doc, deletions, (item, length) => {
      structs += 1;
      restored += weight(item, length);
      flag(item);
      const body = item.parentSub === null && item.content.isCountable() ? bodyAround(item) : null;
      if (!body) return;
      const more = bodies.get(body) ?? { paragraphs: 0, units: 0 };
      bodies.set(body, more);
      if (item.parent === body) more.paragraphs += length;
      else more.units += length;
    });
  }
  // A restore is one new block, and may split its neighbours.
  const whole = restored > 0 && (size + restored > MAX.bytes || blocksOf(doc) + 3 * structs > MAX.blocks);
  const past =
    whole ||
    [...bodies].some(([body, more]) => body.length + more.paragraphs > LIMIT.paragraphs || bodyUnits(body) + more.units > LIMIT.units) ||
    [...flags].some(([container, more]) => {
      const [held, max] = liveIn(container);
      return held + more > max;
    });
  return past ? { whole } : null;
}

type Count = [value: number, max: number, name: Limited];

/** Every count that undo or redo can raise, by a name that lasts while they do. */
function counts(doc: Y.Doc, whole: boolean): Map<string, Count> {
  const found = new Map<string, Count>();
  const body = (at: string, value: unknown) => {
    if (!(value instanceof Y.XmlFragment)) return;
    found.set(`${at} paragraphs`, [value.length, LIMIT.paragraphs, 'text']);
    found.set(`${at} units`, [bodyUnits(value), LIMIT.units, 'text']);
  };
  const pages = doc.getMap('pages');
  found.set('slides', [slidesOf(pages), MAX.slides, 'slides']);
  for (const [id, page] of pages) {
    if (!(page instanceof Y.Map)) continue;
    body(id, page.get('notes'));
    found.set(`${id} elements`, [live(things(page.get('elements'))), LIMIT.onPage, 'pageElements']);
    for (const [name, element] of sharedMap(page.get('elements')) ?? []) {
      if (!(element instanceof Y.Map)) continue;
      const at = `${id}/${name}`;
      body(at, element.get('body'));
      for (const tracks of ['rows', 'cols']) {
        if (element.has(tracks)) found.set(`${at} ${tracks}`, [live(things(element.get(tracks))), LIMIT.tracks, 'table']);
      }
      for (const [key, cell] of sharedMap(element.get('cells')) ?? []) body(`${at}/${key}`, sharedMap(cell)?.get('body'));
    }
  }
  if (whole) {
    // Counted as the server holds it: without what was deleted and is kept here for redo.
    const lean = new Y.Doc();
    Y.applyUpdate(lean, Y.encodeStateAsUpdate(doc));
    found.set('bytes', [Y.encodeStateAsUpdate(lean).length, MAX.bytes, 'bytes']);
    found.set('blocks', [blocksOf(lean), MAX.blocks, 'blocks']);
    lean.destroy();
  }
  return found;
}

/** A copy of the document on which undo does what it would do on the document itself. */
function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc({ gc: false });
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  // Which item brought another one back is not part of an update, and undo follows it.
  copy.transact((transaction) => {
    for (const structs of doc.store.clients.values()) {
      for (const struct of structs) {
        if (!(struct instanceof Y.Item) || !struct.redone) continue;
        const held = Y.getItemCleanStart(transaction, struct.id);
        Y.getItemCleanEnd(transaction, copy.store, Y.createID(struct.id.client, struct.id.clock + struct.length - 1));
        held.redone = struct.redone;
      }
    }
  });
  return copy;
}

export function createUndoLimits(doc: Y.Doc) {
  // Never less than the size of the document, and cheap to keep.
  let size = Y.encodeStateAsUpdate(doc).length;
  const grow = (update: Uint8Array) => void (size += update.length);
  doc.on('update', grow);
  return {
    /**
     * What taking back `items`, one step, would take past its limit. `rehearse` gives the
     * transactions of that step as they would run on a copy: each is one update.
     */
    passed(items: readonly StackItem[], rehearse: (copy: Y.Doc) => readonly (() => void)[]): Limited | null {
      const found = near(doc, items, size);
      if (!found) return null;
      const copy = copyOf(doc);
      try {
        let before = counts(copy, found.whole);
        for (const take of rehearse(copy)) {
          take();
          const after = counts(copy, found.whole);
          for (const [key, [value, max, name]] of after) if (value > max && value > (before.get(key)?.[0] ?? 0)) return name;
          before = after;
        }
        return null;
      } finally {
        copy.destroy();
      }
    },
    destroy: () => doc.off('update', grow),
  };
}
