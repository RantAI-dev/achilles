// The work of a person that did not reach the server, for a deck: the paragraphs their updates
// touched, in the notes, the boxes and the cells. Deleted boxes count, because the text is in them.
import * as Y from 'yjs';
import { blocksToPm, touchedBy } from '../../../../lib/docSync/recovery';
import type { TouchedReader } from '../../../../lib/docSync/types';
import { sharedMap } from './raw';

/** The paragraph of a body that `item` is, or is inside. */
function paragraphOf(item: Y.Item): Y.XmlElement | null {
  let at: Y.Item | null = item;
  while (at) {
    const parent = at.parent as Y.AbstractType<unknown>;
    const holds = parent._item?.parentSub;
    if (holds === 'body' || holds === 'notes') {
      const found = at.content instanceof Y.ContentType ? (at.content.type as unknown) : null;
      return !at.deleted && found instanceof Y.XmlElement ? found : null;
    }
    at = parent._item;
  }
  return null;
}

/** The things of a Map of things by position, then id; one without a position first, for its text counts too. */
function inOrder(value: unknown): [string, Y.Map<unknown>][] {
  const place = ([id, map]: [string, Y.Map<unknown>]) => `${String(map.get('pos') ?? '')} ${id}`;
  return [...(sharedMap(value) ?? [])]
    .filter((entry): entry is [string, Y.Map<unknown>] => entry[1] instanceof Y.Map)
    .sort((a, b) => (place(a) < place(b) ? -1 : 1));
}

/** Every body of the deck: the slides first, then layouts and masters; in a table row by row. */
function* bodies(pages: unknown): Generator<unknown> {
  const all = inOrder(pages);
  for (const type of ['slide', 'layout', 'master']) {
    for (const [, page] of all.filter(([, found]) => found.get('type') === type)) {
      for (const [, element] of inOrder(page.get('elements'))) {
        yield element.get('body');
        const cells = sharedMap(element.get('cells'));
        if (!cells) continue;
        const places = (key: string) => new Map(inOrder(element.get(key)).map(([id], at) => [id, at]));
        const [rows, cols] = [places('rows'), places('cols')];
        const order = (key: string) => {
          const [row, col] = key.split(':');
          return (rows.get(row) ?? rows.size) * (cols.size + 1) + (cols.get(col) ?? cols.size);
        };
        for (const key of [...cells.keys()].sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1))) yield sharedMap(cells.get(key))?.get('body');
      }
      yield page.get('notes');
    }
  }
}

export const unsavedSlideText: TouchedReader = (doc, updates) => {
  // Asked for only when it is there: asking would add the root to a document that has none.
  if (!doc.share.has('pages')) return [];
  const touched = touchedBy(doc, updates, paragraphOf);
  const found: Y.XmlElement[] = [];
  if (touched.size > 0) {
    for (const body of bodies(doc.getMap('pages'))) {
      if (body instanceof Y.XmlFragment) for (const child of body.toArray()) if (touched.has(child as Y.XmlElement)) found.push(child as Y.XmlElement);
    }
  }
  return blocksToPm(found);
};
