// Undo of text that an earlier undo brought back, by the history of a deck. Yjs 13.6.33 fails both
// cases without the patch in `apps/web/patches`.
import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createHistory } from '../history';
import { layout, master, slide, text } from './cases';
import { docOf } from './docOf';

const TYPING = 'text';

/** One person who types in the text box of a slide; each act is a step of its own. */
function open(...paragraphs: string[]) {
  const doc = docOf({ pages: { m: master, l: layout, s: { ...slide, elements: { t: text(null) } } } });
  const bodyOf = (of: Y.Doc) => {
    const elements = of.getMap<Y.Map<unknown>>('pages').get('s')!.get('elements') as Y.Map<Y.Map<unknown>>;
    return elements.get('t')!.get('body') as Y.XmlFragment;
  };
  const read = (of: Y.Doc) => bodyOf(of).toArray().map((held) => (held as Y.XmlElement).toArray().join('')).join('|');
  const paragraph = (value: string) => {
    const made = new Y.XmlElement('paragraph');
    made.insert(0, [new Y.XmlText(value)]);
    return made;
  };
  const body = bodyOf(doc);
  doc.transact(() => {
    body.delete(0, body.length);
    body.insert(0, paragraphs.map(paragraph));
  });
  const history = createHistory(doc, TYPING);
  const words = (at: number) => (body.get(at) as Y.XmlElement).get(0) as Y.XmlText;
  const act = (write: () => void) => {
    history.cut();
    doc.transact(write, TYPING);
    history.cut();
  };
  return {
    replace: (from: number, to: number, by: string) =>
      act(() => {
        words(0).delete(from, to - from);
        if (by) words(0).insert(from, by);
      }),
    enter: (at: number, place: number) =>
      act(() => {
        const rest = words(at).toString().slice(place);
        words(at).delete(place, rest.length);
        body.insert(at + 1, [paragraph(rest)]);
      }),
    joinToPrevious: (at: number) =>
      act(() => {
        words(at - 1).insert(words(at - 1).length, words(at).toString());
        body.delete(at, 1);
      }),
    undo: () => history.undo(),
    mine: () => read(doc),
    /** What somebody reads who loads the deck now. */
    theirs() {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
      return read(copy);
    },
  };
}

test('undo brings back every letter after two replacements in the same place', () => {
  const deck = open('abcdef');
  deck.replace(1, 4, 'AB');
  deck.replace(3, 5, '');
  deck.undo();
  deck.replace(2, 4, 'C');
  expect(deck.mine()).toBe('aACf');
  deck.undo();
  expect(deck.mine()).toBe('aABef');
  deck.undo();
  expect(deck.mine()).toBe('abcdef');
});

test('after a split and a join were undone everybody reads the same text', () => {
  const deck = open('abcdef', 'ghijk');
  deck.enter(1, 1);
  deck.undo();
  deck.enter(1, 4);
  deck.undo();
  deck.joinToPrevious(1);
  expect(deck.mine()).toBe('abcdefghijk');
  deck.undo();
  expect(deck.mine()).toBe('abcdef|ghijk');
  expect(deck.theirs()).toBe('abcdef|ghijk');
});
