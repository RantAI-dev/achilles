// The whole document as read values, kept up to date from the changes of each transaction. A page,
// and an element in it, is a new object exactly when something that is read of it changed, so that
// what is made from them can tell by identity. Notes are told apart: a page does not look different
// for them.
import * as Y from 'yjs';
import type { Picture } from '../deck';
import { SLIDE_SIZE } from './defaults';
import { imageEntry, slideSize } from './keyValues';
import { readCell, readElement, readPage, sharedMap, type CellEntry, type RawElement, type RawPage } from './raw';
import { readBody, type RawParagraph } from './text';
import { isId, same } from './values';

export interface Applied {
  /** The list of pages, or what orders them or puts one above another, may have changed. */
  tree: boolean;
  /** Slides whose notes changed. */
  notes: Set<string>;
  /** Anything a reader could show changed. */
  any: boolean;
}

/** `written`: elements with a change in a body, which is one object before and after. */
interface Touched { keys: boolean; elements: Set<string>; written: Set<string> }

const TREE_KEYS = ['type', 'pos', 'parent', 'deleted', 'name', 'hidden'];

export class Mirror {
  readonly pages = new Map<string, RawPage>();
  readonly images = new Map<string, Picture>();
  size: readonly [number, number] = SLIDE_SIZE;
  private readonly bodies = new WeakMap<object, RawParagraph[]>();
  private readonly cells = new WeakMap<object, CellEntry | null>();
  private readonly roots;

  constructor(doc: Y.Doc) {
    this.roots = { pages: doc.getMap<unknown>('pages'), images: doc.getMap<unknown>('images'), settings: doc.getMap<unknown>('settings') };
    for (const id of this.roots.pages.keys()) this.openPage(id);
    for (const id of this.roots.images.keys()) this.readImage(id);
    this.readSize();
  }

  /** The paragraphs of a body, read once until it changes. */
  read(body: Y.XmlFragment | null): RawParagraph[] {
    if (!body) return readBody(null);
    let found = this.bodies.get(body);
    if (!found) this.bodies.set(body, (found = readBody(body)));
    return found;
  }

  apply(changed: ReadonlyMap<unknown, Set<string | null>>): Applied {
    const out: Applied = { tree: false, notes: new Set(), any: false };
    const touched = new Map<string, Touched>();
    const touch = (id: string) => {
      let found = touched.get(id);
      if (!found) touched.set(id, (found = { keys: false, elements: new Set(), written: new Set() }));
      return found;
    };
    for (const [type, set] of changed) {
      const keys = [...set].filter((key) => key !== null);
      // From the changed type up to its root.
      let at = type as Y.AbstractType<unknown>;
      const path: { key: string; type: unknown }[] = [];
      while (at._item) {
        path.unshift({ key: at._item.parentSub ?? '', type: at });
        at = at._item.parent as Y.AbstractType<unknown>;
      }
      if (at === this.roots.settings) out.any = this.readSize() || out.any;
      else if (at === this.roots.images && path.length === 0) {
        for (const id of keys) this.readImage(id);
        out.any = true;
      } else if (at !== this.roots.pages) continue;
      else if (path.length === 0) {
        for (const id of keys) this.openPage(id);
        out.tree = out.any = true;
      } else {
        const [page, part, element, within, cell, inner] = path;
        if (!this.pages.has(page.key)) {
          // A page that was not one may be one now.
          if (path.length === 1) {
            this.openPage(page.key);
            out.tree = out.any = true;
          }
          continue;
        }
        if (part?.key === 'notes') {
          this.bodies.delete(part.type as object);
          out.notes.add(page.key);
        } else if (!part) {
          touch(page.key).keys = true;
          if (keys.some((key) => TREE_KEYS.includes(key))) out.tree = true;
          if (keys.includes('elements') || keys.includes('notes')) this.openPage(page.key);
        } else if (part.key === 'elements') {
          if (!element) keys.forEach((id) => touch(page.key).elements.add(id));
          else {
            if (within?.key === 'body') this.bodies.delete(within.type as object);
            if (within?.key === 'cells' && cell) this.cells.delete(cell.type as object);
            if (inner?.key === 'body') this.bodies.delete(inner.type as object);
            touch(page.key).elements.add(element.key);
            if (within?.key === 'body' || inner?.key === 'body') touch(page.key).written.add(element.key);
          }
        }
        out.any = true;
      }
    }
    for (const [id, what] of touched) this.refresh(id, what);
    return out;
  }

  /** Reads again what was touched. A new object for the page only when that reads differently. */
  private refresh(id: string, { keys, elements, written }: Touched): void {
    const map = sharedMap(this.roots.pages.get(id));
    const before = this.pages.get(id);
    if (!map || !before) return;
    const head = keys ? readPage(id, map) : before;
    if (!head) return void this.pages.delete(id);
    const stored = sharedMap(map.get('elements'));
    let changed = !same({ ...head, elements: null }, { ...before, elements: null });
    for (const elementId of elements) changed = this.readInto(before.elements, stored, elementId, written.has(elementId)) || changed;
    if (changed) this.pages.set(id, { ...head, elements: before.elements });
  }

  private openPage(id: string): void {
    const map = sharedMap(this.roots.pages.get(id));
    const head = map && readPage(id, map);
    if (!map || !head) return void this.pages.delete(id);
    const elements = new Map<string, RawElement>();
    const stored = sharedMap(map.get('elements'));
    for (const elementId of stored?.keys() ?? []) this.readInto(elements, stored, elementId);
    this.pages.set(id, { ...head, elements });
  }

  /** Whether the element reads differently now. */
  private readInto(elements: Map<string, RawElement>, stored: Y.Map<unknown> | null, id: string, written = false): boolean {
    const map = sharedMap(stored?.get(id));
    const element = map && readElement(id, map, (key, cell) => this.cell(key, cell));
    if (!element) return elements.delete(id);
    const old = elements.get(id);
    if (old && !written && same(old, element)) return false;
    elements.set(id, element);
    return true;
  }

  private cell(key: string, map: Y.Map<unknown>): CellEntry | null {
    let found = this.cells.get(map);
    // A map can come back under another key, so what was read counts only for its own key.
    if (found?.key !== key) this.cells.set(map, (found = readCell(key, map)));
    return found;
  }

  private readImage(id: string): void {
    const entry = imageEntry(this.roots.images.get(id));
    if (!entry || !isId(id)) return void this.images.delete(id);
    const [src, width, height] = entry;
    const old = this.images.get(id);
    if (old?.src !== src || old.width !== width || old.height !== height) this.images.set(id, { id, src, width, height });
  }

  /** Whether the size is another now. */
  private readSize(): boolean {
    const next = slideSize(this.roots.settings.get('size')) ?? SLIDE_SIZE;
    if (next[0] === this.size[0] && next[1] === this.size[1]) return false;
    this.size = next;
    return true;
  }
}
