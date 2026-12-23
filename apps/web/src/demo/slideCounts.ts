// The counts the limits of a deck are about (the table "Limits" of docs/slides.md), kept by
// difference: of an update only the things and the pieces of text it touched are read.
import * as Y from 'yjs';
import { grewPast } from './sheetCounts';
import { isThing, type Schema, type Type } from './slideSchema';

const LIMITS = {
  slides: 500,
  pages: 2_000,
  masters: 20,
  layouts: 200,
  elements: 20_000,
  pageElements: 500,
  rows: 300,
  cols: 300,
  liveRows: 75,
  liveCols: 75,
  tableCells: 10_000,
  cells: 40_000,
  images: 2_000,
  paragraphs: 1_000,
  units: 32_767,
} as const;
type Count = keyof typeof LIMITS;

/** What one update, or the first reading of a deck, touched. */
export interface Touched {
  /** Pages, elements, rows, columns and cells it made or wrote to. */
  things: ReadonlySet<Y.Map<unknown>>;
  /** Those it made. */
  new: ReadonlySet<Y.Map<unknown>>;
  /** How many entries of `images` it made. */
  images: number;
  /** The paragraphs, texts and inline elements it made or wrote into. */
  text: ReadonlySet<Type>;
  /** Those it deleted. */
  gone: readonly Type[];
}

/** What holds a count of the whole deck. */
const DECK = {};

interface Held {
  /** The paragraph of a piece, or the body of a paragraph. */
  in: Type;
  units: number;
}

export class Counts {
  private readonly totals = new Map<Count, Map<object, number>>();
  /** The slides, elements, rows and columns that are counted as not deleted. */
  private readonly live = new Set<Y.Map<unknown>>();
  private readonly paragraphs = new Map<Type, Held>();
  /** Texts and inline elements. */
  private readonly pieces = new Map<Type, Held>();
  /** The totals the change under way moved, with what each was before it. */
  private moved = new Map<Map<object, number>, Map<object, [before: number, limit: number]>>();

  /** Reads the whole deck once. One past a limit still loads. */
  constructor(private readonly schema: Schema) {
    const things = new Set<Y.Map<unknown>>();
    const text = new Set<Type>();
    const read = (thing: unknown) => {
      if (!(thing instanceof Y.Map)) return;
      things.add(thing);
      thing.forEach((held: unknown) => {
        if (held instanceof Y.Map) held.forEach(read);
        else if (held instanceof Y.XmlFragment) {
          for (const paragraph of held.toArray()) {
            text.add(paragraph as unknown as Type);
            if (paragraph instanceof Y.XmlElement) for (const piece of paragraph.toArray()) text.add(piece as unknown as Type);
          }
        }
      });
    };
    schema.roots.pages.forEach(read);
    this.take({ things, new: things, images: schema.roots.images.size, text, gone: [] });
  }

  private add(count: Count, key: object, change: number): void {
    if (change === 0) return;
    let totals = this.totals.get(count);
    if (!totals) this.totals.set(count, (totals = new Map()));
    const total = totals.get(key) ?? 0;
    let moved = this.moved.get(totals);
    if (!moved) this.moved.set(totals, (moved = new Map()));
    if (!moved.has(key)) moved.set(key, [total, LIMITS[count]]);
    totals.set(key, total + change);
  }

  /** Counts what changed, and says whether a count rose past its limit. */
  take(touched: Touched): boolean {
    this.moved = new Map();
    this.takeOff(touched.gone);
    for (const thing of touched.new) this.stored(thing);
    this.add('images', DECK, touched.images);
    for (const thing of touched.things) this.liveness(thing);
    // Paragraphs first: a piece is counted only in a paragraph that is.
    const pieces: Type[] = [];
    for (const type of touched.text) {
      if (type._item?.deleted) continue;
      if (this.schema.nodeOf(type)?.at === 'paragraph') this.paragraph(type);
      else pieces.push(type);
    }
    for (const type of pieces) this.piece(type);
    for (const [totals, keys] of this.moved) {
      for (const [key, [before, limit]] of keys) if (grewPast(before, totals.get(key) ?? 0, limit)) return true;
    }
    return false;
  }

  /** The counts of what is stored, which never fall. */
  private stored(thing: Y.Map<unknown>): void {
    const node = this.schema.nodeOf(thing as unknown as Type);
    const map = (thing as unknown as Type)._item!.parent as Type;
    if (node?.at === 'page') {
      this.add('pages', DECK, 1);
      if (node.type !== 'slide') this.add(node.type === 'master' ? 'masters' : 'layouts', DECK, 1);
    } else if (node?.at === 'element') {
      this.add('elements', DECK, 1);
    } else if (node?.at === 'track') {
      this.add(this.schema.nodeOf(map)?.at === 'rows' ? 'rows' : 'cols', map, 1);
    } else if (node?.at === 'cell') {
      this.add('cells', DECK, 1);
      this.add('tableCells', map, 1);
    }
  }

  /** Reads whether a thing is deleted and moves its count of those that are not. */
  private liveness(thing: Y.Map<unknown>): void {
    const node = this.schema.nodeOf(thing as unknown as Type);
    if (!isThing(node) || node.at === 'cell' || (node.at === 'page' && node.type !== 'slide')) return;
    const map = (thing as unknown as Type)._item!.parent as Type;
    const live = !thing.has('deleted');
    if (live === this.live.has(thing)) return;
    if (live) this.live.add(thing);
    else this.live.delete(thing);
    const change = live ? 1 : -1;
    if (node.at === 'page') this.add('slides', DECK, change);
    else if (node.at === 'element') this.add('pageElements', map, change);
    else this.add(this.schema.nodeOf(map)?.at === 'rows' ? 'liveRows' : 'liveCols', map, change);
  }

  /** The pieces first, so that a paragraph then gives back only what is left of it. */
  private takeOff(gone: readonly Type[]): void {
    for (const type of gone) {
      const piece = this.pieces.get(type);
      if (piece) this.addUnits(piece.in, -piece.units);
      this.pieces.delete(type);
    }
    for (const type of gone) {
      const paragraph = this.paragraphs.get(type);
      if (!paragraph) continue;
      this.add('paragraphs', paragraph.in, -1);
      this.add('units', paragraph.in, -paragraph.units);
      this.paragraphs.delete(type);
    }
  }

  private paragraph(type: Type): void {
    if (this.paragraphs.has(type)) return;
    const body = type._item!.parent as Type;
    this.paragraphs.set(type, { in: body, units: 0 });
    this.add('paragraphs', body, 1);
  }

  /** A break, a slide number and an empty text count one unit each. */
  private piece(type: Type): void {
    const paragraph = type._item?.parent as Type | undefined;
    if (!paragraph || !this.paragraphs.has(paragraph)) return;
    const units = type instanceof Y.XmlText ? Math.max(1, type.length) : 1;
    const before = this.pieces.get(type)?.units ?? 0;
    this.pieces.set(type, { in: paragraph, units });
    this.addUnits(paragraph, units - before);
  }

  private addUnits(paragraph: Type, change: number): void {
    const held = this.paragraphs.get(paragraph);
    if (!held) return;
    held.units += change;
    this.add('units', held.in, change);
  }
}
