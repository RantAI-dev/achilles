// The text a person had not saved: the paragraphs their updates touched, wherever in the deck.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { unsavedSlideText } from '../touched';
import { box, layout, master, slide, text } from './cases';
import { copyOf, docOf } from './docOf';

type Shared = Y.Map<unknown>;
const words = (...all: string[]) => all.map((one) => ({ content: [one] }));
const DECK = {
  pages: {
    m: master,
    l: layout,
    b: { ...slide, pos: 'W', elements: { t: text(['title', 0], { body: words('second') }) } },
    a: {
      ...slide,
      pos: 'A',
      notes: words('note'),
      elements: {
        y: box('B', { body: words('later box') }),
        x: box('A', { body: words('kept', 'typed') }),
        g: {
          kind: 'table', pos: 'C', frame: [0, 0, 5, 5], rows: { r: { pos: 'V', size: 1 } },
          cols: { d: { pos: 'B', size: 1 }, c: { pos: 'A', size: 1 } }, cells: { 'r:d:n': { body: words('right') }, 'r:c:n': { body: words('left') } },
        },
      },
    },
  },
};

const at = (doc: Y.Doc, page: string, element?: string, cell?: string): Y.XmlFragment => {
  const held = doc.getMap<Shared>('pages').get(page)!;
  if (!element) return held.get('notes') as Y.XmlFragment;
  const found = (held.get('elements') as Y.Map<Shared>).get(element)!;
  return (cell ? (found.get('cells') as Y.Map<Shared>).get(cell)! : found).get('body') as Y.XmlFragment;
};
const textOf = (body: Y.XmlFragment, paragraph = 0) => (body.get(paragraph) as Y.XmlElement).get(0) as Y.XmlText;

/** The updates `change` makes on the document, and the document after it. */
function unsaved(change: (doc: Y.Doc) => void) {
  const doc = copyOf(docOf(DECK));
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => updates.push(update));
  change(doc);
  return { doc, updates };
}

const read = ({ doc, updates }: ReturnType<typeof unsaved>) =>
  unsavedSlideText(doc, updates).map((node) => (node.content ?? []).map((child) => child.text).join(''));

describe('unsaved text of a deck', () => {
  test('the touched paragraphs, in the order of the deck, deleted boxes and cells too', () => {
    const work = unsaved((doc) => {
      textOf(at(doc, 'b', 't')).insert(0, '2 ');
      textOf(at(doc, 'a')).insert(0, 'n ');
      textOf(at(doc, 'a', 'y')).delete(0, 6);
      textOf(at(doc, 'a', 'x'), 1).insert(0, 'x ');
      textOf(at(doc, 'a', 'g', 'r:d:n')).insert(0, '! ');
      textOf(at(doc, 'a', 'g', 'r:c:n')).insert(0, '! ');
      (doc.getMap<Shared>('pages').get('a')!.get('elements') as Y.Map<Shared>).get('x')!.set('deleted', true);
    });
    expect(read(work)).toEqual(['x typed', 'box', '! left', '! right', 'n note', '2 second']);
    expect(unsavedSlideText(work.doc, work.updates)).not.toBe(unsavedSlideText(work.doc, work.updates));
  });

  test('a new paragraph with its marks, and nothing for a paragraph that is gone or a change that is no text', () => {
    const work = unsaved((doc) => {
      const made = new Y.XmlElement('paragraph');
      const run = new Y.XmlText();
      run.insert(0, 'new', { bold: {} });
      made.insert(0, [run]);
      at(doc, 'b', 't').insert(1, [made]);
      doc.getMap<Shared>('pages').get('a')!.set('name', 'Named');
      at(doc, 'a', 'y').delete(0, 1);
    });
    expect(unsavedSlideText(work.doc, work.updates)).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'new', marks: [{ type: 'bold' }] }] }]);
  });

  test('a document without a deck stays without one', () => {
    const doc = new Y.Doc();
    expect(unsavedSlideText(doc, [])).toEqual([]);
    expect([...doc.share.keys()]).toEqual([]);
  });
});
