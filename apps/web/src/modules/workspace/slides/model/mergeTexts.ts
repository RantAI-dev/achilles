// A merge joins the texts of its cells in the first one. A covered body stays, with its first
// paragraph emptied, so that what another types there at the same time is kept (rules W2 and R8).
import * as Y from 'yjs';
import { blocksOf, inlineOf, paragraphOf } from './build';
import { copyBody, TooLarge } from './copy';
import { ATTRIBUTE_RULES } from './keys';
import { LIMIT } from './limits';
import { fragment } from './raw';
import type { Stored } from './tableActions';
import { bodyUnits, isBlank, readBody, type RawParagraph } from './text';
import { sizeOf, type Write } from './writer';

const isParagraph = (node: unknown): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === 'paragraph';

const unitsOf = (paragraphs: readonly RawParagraph[]): number =>
  paragraphs.flatMap(({ items }) => items).reduce((sum, item) => sum + ('el' in item ? 1 : item.text.length), 0);

/** Makes a paragraph without text into this one. */
function fill(paragraph: Y.XmlElement, { attrs, items }: RawParagraph): void {
  for (const key of Object.keys(ATTRIBUTE_RULES)) if (!(key in attrs)) paragraph.removeAttribute(key);
  for (const [key, value] of Object.entries(attrs)) paragraph.setAttribute(key, value as string);
  paragraph.insert(paragraph.length, inlineOf(items));
}

/** Takes away what a paragraph holds. A text node stays, without letters. */
function clear(paragraph: Y.XmlElement): void {
  for (let at = paragraph.length - 1; at >= 0; at--) {
    const child = paragraph.get(at);
    if (child instanceof Y.XmlText) child.delete(0, child.length);
    else if (child.nodeName === 'hardBreak' || child.nodeName === 'slideNumber') paragraph.delete(at, 1);
  }
}

/** Takes the text out of a stored body, when it has some. Its first paragraph stays. */
export function emptied(value: unknown): Write[] {
  const body = fragment(value);
  const held = readBody(body);
  return body && !isBlank(held) ? emptying(body, held) : [];
}

/** Undo puts back what is taken away, so each of these counts the size of what it takes. */
function emptying(body: Y.XmlFragment, held: readonly RawParagraph[]): Write[] {
  const [first, ...rest] = body.toArray().filter(isParagraph);
  const further = rest.map((paragraph, at): Write => ({
    tracked: true,
    bytes: sizeOf(held[at + 1]),
    run: () => body.delete(body.toArray().indexOf(paragraph), 1),
  }));
  return [...further, { tracked: true, bytes: sizeOf(held[0]), places: first.length, run: () => clear(first) }];
}

/**
 * Moves the texts of `beside`, the other cells at the first crossing, and of `covered` to the end of
 * `first`, a cell that is there unless `made`. Writes nothing where no covered cell holds any.
 */
export function joinTexts(first: Stored, made: boolean, beside: readonly Stored[], covered: readonly Stored[]): Write[] {
  const withText = (cells: readonly Stored[]) =>
    cells.map(({ map }) => ({ map, paragraphs: copyBody(map.get('body')) })).filter(({ paragraphs }) => !isBlank(paragraphs));
  const under = withText(covered);
  if (under.length === 0) return [];
  const sources = [...withText(beside), ...under];
  const joined = sources.flatMap(({ paragraphs }) => paragraphs);

  const body = made ? null : fragment(first.map.get('body'));
  // Only another program leaves a cell without a body, and none can be given later: the texts stay.
  if (!made && !body) return [];
  const own = copyBody(body);
  // An empty body takes the texts into the paragraph it has, so no empty line stands above them.
  const blank = isBlank(own);
  const count = joined.length + (blank ? 0 : own.length);
  if (count > LIMIT.paragraphs || bodyUnits(body) + unitsOf(joined) > LIMIT.units) throw new TooLarge('text');

  const adding = joined.map((paragraph, at): Write => ({
    tracked: true,
    bytes: sizeOf(paragraph),
    sets: blocksOf(paragraph),
    run: () => {
      const into = fragment(first.map.get('body'))!;
      const empty = at === 0 && blank ? into.toArray().find(isParagraph) : undefined;
      if (empty) fill(empty, paragraph);
      else into.push([paragraphOf(paragraph)]);
    },
  }));
  // Added before anything is taken away, for one who gets the transactions one by one.
  return [...adding, ...sources.flatMap(({ map, paragraphs }) => emptying(fragment(map.get('body'))!, paragraphs))];
}
