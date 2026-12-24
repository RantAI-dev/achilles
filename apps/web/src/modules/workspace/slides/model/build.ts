// New pages and boxes as plain data, and the writes that make them: each thing complete in the write
// that makes it (rules W1 and W3), a long body and the cells of a table in the writes after.
import * as Y from 'yjs';
import { randomUuid } from '../../../../lib/randomUuid';
import type { Values } from './keys';
import type { RawParagraph } from './text';
import { sizeOf, type Write } from './writer';

export interface CellSpec { values: Values; body: readonly RawParagraph[] }
export interface BoxSpec {
  values: Values;
  body?: readonly RawParagraph[];
  table?: { rows: readonly [string, Values][]; cols: readonly [string, Values][]; cells: readonly [string, CellSpec][] };
}
export interface PageSpec {
  values: Values;
  notes: readonly RawParagraph[];
  elements: readonly [string, BoxSpec][];
}

export const EMPTY: RawParagraph = { attrs: {}, items: [] };

/** 48 random bits, long enough that the seed and the import never meet it. */
export const newId = (): string => randomUuid().replace(/-/g, '').slice(-12);

/** What a paragraph holds, as the new elements and texts for it. */
export function inlineOf(items: RawParagraph['items']): (Y.XmlElement | Y.XmlText)[] {
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  let text: Y.XmlText | null = null;
  let length = 0;
  for (const item of items) {
    if ('el' in item) {
      children.push(new Y.XmlElement(item.el));
      text = null;
      continue;
    }
    if (!text) {
      children.push((text = new Y.XmlText()));
      length = 0;
    }
    // Always with its marks, also none: without them it would take those of the text before.
    text.insert(length, item.text, { ...item.marks } as Record<string, object>);
    length += item.text.length;
  }
  return children;
}

export function paragraphOf({ attrs, items }: RawParagraph): Y.XmlElement {
  const paragraph = new Y.XmlElement('paragraph');
  for (const [key, value] of Object.entries(attrs)) paragraph.setAttribute(key, value as string);
  paragraph.insert(0, inlineOf(items));
  return paragraph;
}

export const blocksOf = ({ attrs, items }: RawParagraph): number =>
  1 + Object.keys(attrs).length + items.reduce((sum, item) => sum + ('el' in item ? 1 : 1 + 2 * Object.keys(item.marks).length), 0);

export class Build {
  readonly writes: Write[] = [];
  blocks = 0;
  bytes = 0;

  private add(blocks: number, bytes: number, run: () => void): void {
    this.blocks += blocks;
    this.bytes += bytes;
    this.writes.push({ tracked: false, bytes, run });
  }

  /** One new shared Map with all it must have, set under `key`. */
  private thing(
    into: Y.Map<unknown>,
    key: string,
    values: Values,
    bodies: readonly [string, readonly RawParagraph[]][] = [],
    maps: readonly string[] = [],
  ): { made: Y.Map<unknown>; nested: Y.Map<unknown>[] } {
    const made = new Y.Map<unknown>();
    for (const [name, value] of Object.entries(values)) made.set(name, value);
    const nested = maps.map((name) => made.set(name, new Y.Map<unknown>()) as Y.Map<unknown>);
    let blocks = 1 + Object.keys(values).length + maps.length;
    let bytes = sizeOf(values);
    const later: [Y.XmlFragment, RawParagraph][] = [];
    for (const [name, [first = EMPTY, ...rest]] of bodies) {
      const body = new Y.XmlFragment();
      body.insert(0, [paragraphOf(first)]);
      made.set(name, body);
      blocks += 1 + blocksOf(first);
      bytes += sizeOf(first);
      for (const paragraph of rest) later.push([body, paragraph]);
    }
    this.add(blocks, bytes, () => into.set(key, made));
    for (const [body, paragraph] of later) this.add(blocksOf(paragraph), sizeOf(paragraph), () => body.push([paragraphOf(paragraph)]));
    return { made, nested };
  }

  /** A row or column. */
  track(into: Y.Map<unknown>, id: string, values: Values): Y.Map<unknown> {
    return this.thing(into, id, values).made;
  }

  /** A cell without text. */
  cell(cells: Y.Map<unknown>, key: string, values: Values = {}): Y.Map<unknown> {
    return this.thing(cells, key, values, [['body', [EMPTY]]]).made;
  }

  box(elements: Y.Map<unknown>, id: string, { values, body, table }: BoxSpec): Y.Map<unknown> {
    const { made, nested } = this.thing(elements, id, values, body ? [['body', body]] : [], table ? ['rows', 'cols', 'cells'] : []);
    if (table) {
      const [rows, cols, cells] = nested;
      for (const [row, held] of table.rows) this.thing(rows, row, held);
      for (const [col, held] of table.cols) this.thing(cols, col, held);
      for (const [key, cell] of table.cells) this.thing(cells, key, cell.values, [['body', cell.body]]);
    }
    return made;
  }

  /** A slide, made hidden. */
  page(pages: Y.Map<unknown>, id: string, { values, notes, elements }: PageSpec): Y.Map<unknown> {
    const { made, nested } = this.thing(pages, id, { ...values, deleted: true }, [['notes', notes]], ['elements']);
    for (const [elementId, spec] of elements) this.box(nested[0], elementId, spec);
    return made;
  }
}
