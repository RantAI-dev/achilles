// Random typing, deleting, formatting and block moves on a document in the XML shape of
// crates/achilles-doc-codec/doc-schema.v1.json, with a record of every letter that must survive.
//
// Every typed letter is a character of its own. So that "typed and not deleted" stays well defined
// while two people edit, only the person who made a block types in it, deletes from it, moves it or
// removes it: a copy made by a move cannot then lose another person's letters. Both edit the blocks
// that were there at the start, and both format anything.
import * as Y from 'yjs';
import { fragmentOf, paragraph, plainText, textsUnder } from './docs';

export type Random = (below: number) => number;

export function seeded(seed: number): Random {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % below);
  };
}

function node(name: string, children: (Y.XmlElement | Y.XmlText)[], attrs: Record<string, unknown> = {}): Y.XmlElement {
  const element = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value as string);
  element.insert(0, children);
  return element;
}

const run = (value: string) => {
  const text = new Y.XmlText();
  text.insert(0, value);
  return text;
};

/** Replaces the whole document with one block of most kinds. */
export function fillShared(doc: Y.Doc): void {
  const fragment = fragmentOf(doc);
  doc.transact(() => {
    fragment.delete(0, fragment.length);
    fragment.push([
      paragraph('Shared plan for the launch'),
      node('heading', [run('What we agreed')], { level: 2 }),
      node('blockquote', [paragraph('A line someone said')]),
      node('bulletList', [node('listItem', [paragraph('First item')]), node('listItem', [paragraph('Second item')])]),
      node('codeBlock', [run('let total = 0')], { language: 'ts' }),
    ]);
  });
}

export class Ledger {
  readonly alive = new Set<string>();
  readonly deleted = new Set<string>();

  add(letters: string): void {
    for (const letter of letters) this.alive.add(letter);
  }

  remove(text: string): void {
    for (const letter of text) {
      if (this.alive.delete(letter)) this.deleted.add(letter);
    }
  }
}

export class Writer {
  private next: number;
  readonly mark: string;

  constructor(
    private readonly random: Random,
    private readonly ledger: Ledger,
    index: number,
  ) {
    // CJK ranges: each letter is one UTF-16 unit, and the two writers never share one.
    this.next = 0x4e00 + index * 0x1000;
    this.mark = ['①', '②'][index];
  }

  private letters(): string {
    let out = '';
    for (let i = this.random(4); i >= 0; i -= 1) out += String.fromCharCode(this.next++);
    this.ledger.add(out);
    return out;
  }

  private ownBlocks(doc: Y.Doc): { index: number; block: Y.XmlElement; text: Y.XmlText }[] {
    return fragmentOf(doc)
      .toArray()
      .flatMap((block, index) => {
        const [text] = textsUnder(block as Y.XmlElement);
        return text && plainText(text).startsWith(this.mark) ? [{ index, block: block as Y.XmlElement, text }] : [];
      });
  }

  /** A text this writer may type in, with the first place they may touch. */
  private target(doc: Y.Doc): { text: Y.XmlText; from: number; code: boolean } {
    const blocks = fragmentOf(doc).toArray() as Y.XmlElement[];
    const places = blocks.flatMap((block) =>
      textsUnder(block).flatMap((text) => {
        const first = plainText(text)[0];
        if (first === '①' || first === '②') return first === this.mark ? [{ text, from: 1, code: false }] : [];
        return [{ text, from: 0, code: block.nodeName === 'codeBlock' }];
      }),
    );
    return places[this.random(places.length)];
  }

  type(doc: Y.Doc): void {
    const { text, from } = this.target(doc);
    const at = from + this.random(text.length - from + 1);
    doc.transact(() => text.insert(at, this.letters()));
  }

  erase(doc: Y.Doc): void {
    const { text, from } = this.target(doc);
    if (text.length <= from) return;
    const at = from + this.random(text.length - from);
    const length = 1 + this.random(Math.min(5, text.length - at));
    this.ledger.remove(plainText(text).slice(at, at + length));
    doc.transact(() => text.delete(at, length));
  }

  format(doc: Y.Doc): void {
    const texts = (fragmentOf(doc).toArray() as Y.XmlElement[])
      .filter((block) => block.nodeName !== 'codeBlock')
      .flatMap(textsUnder)
      .filter((text) => text.length > 0);
    const text = texts[this.random(texts.length)];
    const at = this.random(text.length);
    const length = 1 + this.random(text.length - at);
    const link = { href: 'https://example.com/a', target: '_blank', rel: 'noopener noreferrer nofollow' };
    const marks = [{ bold: {} }, { italic: {} }, { strike: {} }, { link }, { bold: null }, { italic: null }, { link: null }];
    doc.transact(() => text.format(at, length, marks[this.random(marks.length)]));
  }

  addBlock(doc: Y.Doc): void {
    const fragment = fragmentOf(doc);
    const at = this.random(fragment.length + 1);
    doc.transact(() => fragment.insert(at, [paragraph(this.mark + this.letters())]));
  }

  moveBlock(doc: Y.Doc): void {
    const own = this.ownBlocks(doc);
    if (own.length === 0) return;
    const { index, text } = own[this.random(own.length)];
    const fragment = fragmentOf(doc);
    doc.transact(() => {
      const copy = new Y.XmlElement('paragraph');
      const copied = new Y.XmlText();
      copy.insert(0, [copied]);
      const delta = text.toDelta() as { insert: string; attributes?: object }[];
      fragment.delete(index, 1);
      fragment.insert(this.random(fragment.length + 1), [copy]);
      copied.applyDelta(delta);
    });
  }

  removeBlock(doc: Y.Doc): void {
    const own = this.ownBlocks(doc);
    if (own.length === 0) return;
    const { index, text } = own[this.random(own.length)];
    this.ledger.remove(plainText(text));
    doc.transact(() => fragmentOf(doc).delete(index, 1));
  }

  /** One random change. */
  act(doc: Y.Doc): void {
    const roll = this.random(100);
    if (roll < 45) this.type(doc);
    else if (roll < 62) this.erase(doc);
    else if (roll < 77) this.format(doc);
    else if (roll < 85) this.addBlock(doc);
    else if (roll < 95) this.moveBlock(doc);
    else this.removeBlock(doc);
  }
}

const sorted = (record: object) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

/** A document as plain data, the same for two documents with the same content. */
export function contentOf(node_: Y.XmlFragment | Y.XmlElement | Y.XmlText): unknown {
  if (node_ instanceof Y.XmlText) {
    return (node_.toDelta() as { insert: string; attributes?: object }[]).map((part) => [
      part.insert,
      sorted(part.attributes ?? {}),
    ]);
  }
  const children = node_.toArray().map((child) => contentOf(child as Y.XmlElement));
  return node_ instanceof Y.XmlElement ? [node_.nodeName, sorted(node_.getAttributes()), children] : children;
}

/** The letters that are missing, repeated, or back after a deletion; all empty when all is well. */
export function lettersWrong(doc: Y.Doc, ledger: Ledger) {
  const count = new Map<string, number>();
  for (const text of textsUnder(fragmentOf(doc))) {
    for (const letter of plainText(text)) count.set(letter, (count.get(letter) ?? 0) + 1);
  }
  return {
    missing: [...ledger.alive].filter((letter) => !count.has(letter)),
    repeated: [...ledger.alive].filter((letter) => (count.get(letter) ?? 0) > 1),
    returned: [...ledger.deleted].filter((letter) => count.has(letter)),
  };
}
