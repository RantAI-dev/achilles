// The whole workbook as stored. It reads a document once and then only the types a transaction
// changed.
import * as Y from 'yjs';
import { SheetMirror } from './sheetMirror';
import type { RawChange, RawSheet, RawWorkbook, SheetStyle } from './types';

type Changed = Map<unknown, Set<string | null>>;

/** A plain object, which a number, a list, bytes or a shared type are not. */
const isObject = (value: unknown): value is SheetStyle =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

export function rootsOf(doc: Y.Doc) {
  return {
    order: doc.getArray<string>('order'),
    sheets: doc.getMap<Y.Map<unknown>>('sheets'),
    styles: doc.getMap<SheetStyle>('styles'),
    names: doc.getMap<string>('names'),
    settings: doc.getMap<string>('settings'),
  };
}

export class BookMirror {
  private readonly sheetMap = new Map<string, RawSheet>();
  private readonly styleMap = new Map<string, SheetStyle>();
  private readonly nameMap = new Map<string, string>();
  readonly raw: RawWorkbook = { order: [], sheets: this.sheetMap, styles: this.styleMap, names: this.nameMap };
  /** Every entry of `sheets`, also those that are not in the workbook. */
  readonly all = new Map<string, SheetMirror>();
  private readonly owners = new Map<unknown, SheetMirror>();
  /** The roots of the document that is read. */
  roots!: ReturnType<typeof rootsOf>;

  constructor(doc: Y.Doc) {
    this.load(doc);
  }

  /** Writes into the style table; call it inside a transaction. */
  setStyle(id: string, style: SheetStyle): void {
    this.roots.styles.set(id, style);
  }

  /** Reads `doc` from the start, keeping the identity of `raw`. */
  load(doc: Y.Doc): void {
    this.roots = rootsOf(doc);
    this.all.clear();
    this.owners.clear();
    this.sheetMap.clear();
    this.styleMap.clear();
    this.nameMap.clear();
    // A value that is no map is no sheet.
    for (const [id, map] of this.roots.sheets.entries()) if (map instanceof Y.Map) this.open(id, map);
    for (const id of this.roots.styles.keys()) this.readStyle(id);
    this.restyle();
    this.readSettings();
    this.readOrder();
  }

  /** The sheet of the workbook with this id. */
  sheet(id: string): SheetMirror | undefined {
    return this.sheetMap.has(id) ? this.all.get(id) : undefined;
  }

  /** Follows one transaction. */
  apply(changed: Changed): RawChange[] {
    let book = false;
    let order = false;
    const touched = new Set<SheetMirror>();
    /** Sheets of the workbook whose map or types are others now: to be read again as a whole. */
    const replaced = new Set<string>();
    const follow = (id: string) => {
      const before = this.sheetMap.get(id);
      const sheet = this.reopen(id);
      if (!sheet) return;
      touched.add(sheet);
      if (!before || before === sheet.raw) return;
      replaced.add(id);
      if (before.name !== sheet.raw.name) book = true;
    };
    for (const [type, keys] of changed) {
      if (type === this.roots.order) order = true;
      else if (type === this.roots.sheets) {
        order = true;
        for (const id of keys) if (id !== null) follow(id);
      } else if (type === this.roots.styles || type === this.roots.names || type === this.roots.settings) {
        book = true;
        // Only the changed keys, so that an edit does not cost the whole table.
        for (const key of keys) {
          if (key === null) continue;
          if (type === this.roots.styles) this.readStyle(key);
          else if (type === this.roots.names) this.readName(key);
        }
        if (type === this.roots.styles) this.restyle();
        if (type === this.roots.settings) this.readSettings();
      } else {
        const sheet = this.owners.get(type);
        if (!sheet || this.all.get(sheet.id) !== sheet) continue;
        if (type === sheet.map && !sheet.current()) follow(sheet.id);
        else {
          sheet.refresh(type);
          touched.add(sheet);
        }
      }
    }
    const joined = new Set<string>();
    if (order) {
      const before = this.raw.order.join();
      for (const id of this.readOrder()) joined.add(id);
      if (before !== this.raw.order.join()) book = true;
    }
    const out: RawChange[] = book ? [{ kind: 'book' }] : [];
    // A sheet that joins the workbook is read whole, so its cells need no list of their own.
    for (const id of replaced) if (this.sheetMap.has(id)) joined.add(id);
    for (const id of joined) out.push({ kind: 'sheet', sheet: id });
    for (const sheet of touched) {
      const changes = sheet.settle();
      if (joined.has(sheet.id) || this.sheet(sheet.id) !== sheet) continue;
      out.push(...changes);
    }
    return out;
  }

  private open(id: string, map: Y.Map<unknown>): SheetMirror {
    let mirror: SheetMirror | null = null;
    const pending: unknown[] = [];
    const adopt = (type: unknown) => {
      if (mirror) this.owners.set(type, mirror);
      else pending.push(type);
    };
    mirror = new SheetMirror(id, map, adopt);
    for (const type of pending) this.owners.set(type, mirror);
    this.all.set(id, mirror);
    return mirror;
  }

  /** The mirror that now stands for an entry of `sheets`, or null when it has no sheet. */
  private reopen(id: string): SheetMirror | null {
    const map = this.roots.sheets.get(id);
    const old = this.all.get(id);
    if (old && old.map === map && old.current()) return old;
    if (!(map instanceof Y.Map)) {
      this.all.delete(id);
      return null;
    }
    const mirror = this.open(id, map);
    if (this.sheetMap.has(id)) this.sheetMap.set(id, mirror.raw);
    return mirror;
  }

  /** Reads `order` (rules R1 and R2) and gives the sheets that joined the workbook. */
  private readOrder(): string[] {
    const order = [...new Set(this.roots.order.toArray())].filter((id) => this.all.has(id));
    const joined = order.filter((id) => !this.sheetMap.has(id));
    this.raw.order = order;
    const present = new Set(order);
    for (const id of this.sheetMap.keys()) if (!present.has(id)) this.sheetMap.delete(id);
    for (const id of order) this.sheetMap.set(id, (this.all.get(id) as SheetMirror).raw);
    // Which names are part of the workbook depends on which sheets are.
    this.nameMap.clear();
    for (const key of this.roots.names.keys()) this.readName(key);
    return joined;
  }

  private readStyle(id: string): void {
    const style: unknown = this.roots.styles.get(id);
    // A value of another type is no style, and likewise for names and settings.
    if (!isObject(style)) this.styleMap.delete(id);
    else this.styleMap.set(id, style);
  }

  private restyle(): void {
    for (const sheet of this.all.values()) sheet.restyled();
  }

  /** A name of a sheet that is not in the workbook is not part of it (rule R2). */
  private readName(key: string): void {
    const formula: unknown = this.roots.names.get(key);
    const slash = key.indexOf('/');
    if (typeof formula !== 'string' || (slash >= 0 && !this.sheetMap.has(key.slice(0, slash)))) this.nameMap.delete(key);
    else this.nameMap.set(key, formula);
  }

  private readSettings(): void {
    const text = (key: string): string | undefined => {
      const value: unknown = this.roots.settings.get(key);
      return typeof value === 'string' ? value : undefined;
    };
    this.raw.locale = text('locale');
    this.raw.timeZone = text('timeZone');
  }
}
